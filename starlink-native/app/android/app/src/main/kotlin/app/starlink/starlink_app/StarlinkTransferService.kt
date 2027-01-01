package app.starlink.starlink_app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager

/** What the notification shows. */
data class TransferStatus(
    val active: Boolean,
    val title: String,
    val text: String,
    val percent: Int,
    val paused: Boolean,
)

/**
 * Keeps the process, the processor and Wi-Fi awake while files move, and shows
 * the progress with buttons to pause and cancel.
 */
class StarlinkTransferService : Service() {
    companion object {
        private const val CHANNEL = "transfers"
        private const val NOTIFICATION = 1
        private const val PAUSE = "pause"
        private const val RESUME = "resume"
        private const val CANCEL = "cancel"

        /** Time for an interrupted transfer to come back after a restart. */
        private const val RESTART_GRACE_MS = 90_000L

        private val idle = TransferStatus(false, "Starlink", "Looking for your transfer", 0, false)
        private var status = idle
        private var running: StarlinkTransferService? = null

        fun update(context: Context, next: TransferStatus) {
            status = if (next.active) next else idle
            val service = running
            when {
                service != null && next.active -> service.show()
                service != null -> service.stopSelf()
                next.active -> try {
                    val intent = Intent(context, StarlinkTransferService::class.java)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        context.startForegroundService(intent)
                    } else {
                        context.startService(intent)
                    }
                } catch (error: IllegalStateException) {
                    // Not allowed from the background. The next update tries again.
                }
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Transfers", NotificationManager.IMPORTANCE_LOW),
            )
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            PAUSE, RESUME, CANCEL -> StarlinkChannel.send(intent.action!!)
            // Android restarted the service after ending the process. Starting
            // the app lets the engine continue from its checkpoint.
            null -> if (intent == null) {
                FlutterHost.engine(this)
                main.postDelayed({ if (!status.active) stopSelf() }, RESTART_GRACE_MS)
            }
        }
        if (!goForeground()) {
            stopSelf()
            return START_NOT_STICKY
        }
        // The transfer may have ended while Android was starting this service.
        if (intent != null && !status.active) {
            stopSelf()
            return START_NOT_STICKY
        }
        holdLocks()
        return START_STICKY
    }

    /** Android 15 limits this kind of service to six hours a day. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        StarlinkChannel.send(PAUSE)
        stopSelf()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        running = null
        wakeLock?.takeIf { it.isHeld }?.release()
        wifiLock?.takeIf { it.isHeld }?.release()
        NetworkLocks.releaseDiscovery("service")
        super.onDestroy()
    }

    private fun goForeground(): Boolean = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION,
                notification(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NOTIFICATION, notification())
        }
        true
    } catch (error: IllegalStateException) {
        false
    }

    @Suppress("DEPRECATION", "WakelockTimeout")
    private fun holdLocks() {
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "starlink:transfer")
                .apply { acquire() }
        }
        // Android 14 turns every Wi-Fi lock into the low latency one, which may
        // lower the throughput. A busy connection keeps the radio awake anyway.
        if (wifiLock == null && Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            wifiLock = applicationContext.getSystemService(WifiManager::class.java)
                ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "starlink:transfer")
                ?.apply { acquire() }
        }
        NetworkLocks.holdDiscovery(this, "service")
    }

    private fun show() {
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification())
    }

    private fun notification(): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        builder
            .setSmallIcon(R.drawable.ic_stat_starlink)
            .setContentTitle(status.title)
            .setContentText(status.text)
            .setProgress(100, status.percent, !status.active)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
        if (status.active) {
            builder.addAction(
                if (status.paused) button(RESUME, "Resume") else button(PAUSE, "Pause"),
            )
            builder.addAction(button(CANCEL, "Cancel"))
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    private fun button(action: String, label: String): Notification.Action {
        val intent = PendingIntent.getService(
            this,
            action.hashCode(),
            Intent(this, StarlinkTransferService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val icon = Icon.createWithResource(this, R.drawable.ic_stat_starlink)
        return Notification.Action.Builder(icon, label, intent).build()
    }
}
