package app.starlink.starlink_app

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager

/**
 * Keeps the processor and the Wi-Fi radio awake from the moment a transfer
 * connects until it has ended. A radio in power saving answers seconds late.
 */
object TransferLocks {
    private var wake: PowerManager.WakeLock? = null
    private var wifi: List<WifiManager.WifiLock> = emptyList()

    @Synchronized
    @Suppress("DEPRECATION", "WakelockTimeout")
    fun hold(context: Context) {
        if (wake != null) return
        val app = context.applicationContext
        wake = app.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "starlink:transfer")
            .apply { acquire() }
        // The first works while Starlink is on the screen, the second, up to
        // Android 13, also while it is not.
        val modes = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                add(WifiManager.WIFI_MODE_FULL_LOW_LATENCY)
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                add(WifiManager.WIFI_MODE_FULL_HIGH_PERF)
            }
        }
        val manager = app.getSystemService(WifiManager::class.java)
        wifi = modes.mapNotNull { mode ->
            manager?.createWifiLock(mode, "starlink:transfer:$mode")?.apply { acquire() }
        }
        NetworkLocks.holdDiscovery(app, "transfer")
        StarlinkChannel.keepScreenOn(true)
    }

    @Synchronized
    fun release() {
        wake?.takeIf { it.isHeld }?.release()
        wake = null
        wifi.filter { it.isHeld }.forEach { it.release() }
        wifi = emptyList()
        NetworkLocks.releaseDiscovery("transfer")
        StarlinkChannel.keepScreenOn(false)
    }
}
