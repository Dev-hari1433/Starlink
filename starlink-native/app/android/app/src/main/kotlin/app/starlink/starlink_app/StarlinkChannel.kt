package app.starlink.starlink_app

import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.WindowManager
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.Executors

/** The Android half of `MobilePlatform` in Dart. */
object StarlinkChannel : MethodChannel.MethodCallHandler {
    private const val PICK_FILES = 4711
    private const val PICK_FOLDER = 4712

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var context: Context
    private lateinit var files: OutgoingFiles
    private lateinit var hotspot: DirectHotspot
    private lateinit var mobileData: MobileData
    private var channel: MethodChannel? = null
    private var picking: MethodChannel.Result? = null

    /** Copies of shared content that Dart has not taken yet. */
    private val shared = mutableListOf<String>()

    /** Needed to open the system's file picker. */
    var activity: Activity? = null
        set(value) {
            field = value
            applyScreen()
        }

    private var screenOn = false

    /**
     * While a transfer is on the screen, it stays lit: Android keeps the Wi-Fi
     * radio at full speed only until the screen turns off.
     */
    fun keepScreenOn(on: Boolean) {
        screenOn = on
        applyScreen()
    }

    private fun applyScreen() {
        val window = activity?.window ?: return
        if (screenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    fun attach(context: Context, messenger: BinaryMessenger) {
        this.context = context
        files = OutgoingFiles(context)
        worker.execute { files.clear() }
        hotspot = DirectHotspot(context.applicationContext)
        hotspot.onEnded = { send("boostEnded") }
        mobileData = MobileData(context.applicationContext) { handle ->
            main.post { channel?.invokeMethod("mobileNetwork", handle) }
        }
        channel = MethodChannel(messenger, "app.starlink/native").also {
            it.setMethodCallHandler(this)
        }
    }

    /** Sends a button press of the notification to the app. */
    fun send(method: String) {
        channel?.invokeMethod(method, null)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "deviceInfo" -> result.success(deviceInfo())
            "wifiLink" -> result.success(wifiLink())
            "takeShared" -> {
                result.success(shared.toList())
                shared.clear()
            }
            "pickFiles" -> pick(
                Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true),
                PICK_FILES,
                result,
            )
            "pickFolder" -> pick(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER, result)
            "startBoost" -> hotspot.start(activity) { network, problem ->
                if (network == null) {
                    result.error("boost", problem, null)
                } else {
                    result.success(
                        mapOf(
                            "name" to network.name,
                            "password" to network.password,
                            "frequency" to network.frequency,
                        ),
                    )
                }
            }
            "stopBoost" -> {
                hotspot.stop()
                result.success(null)
            }
            "useMobileData" -> {
                mobileData.request(call.arguments == true)
                result.success(null)
            }
            "openDownloads" -> {
                context.startActivity(
                    Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                result.success(null)
            }
            "updateActivity" -> {
                StarlinkTransferService.update(
                    context,
                    TransferStatus(
                        active = call.argument<Boolean>("active") == true,
                        title = call.argument<String>("title").orEmpty(),
                        text = call.argument<String>("text").orEmpty(),
                        percent = call.argument<Int>("percent") ?: 0,
                        paused = call.argument<Boolean>("paused") == true,
                    ),
                )
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    /** Band and link rate. The name of the network would need the location. */
    private fun wifiLink(): Map<String, Int>? {
        @Suppress("DEPRECATION")
        val link = context.applicationContext
            .getSystemService(WifiManager::class.java)?.connectionInfo ?: return null
        // Without a connection, Android answers -1.
        if (link.frequency <= 0) return null
        val receiving = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            link.rxLinkSpeedMbps
        } else {
            0
        }
        return mapOf("frequency" to link.frequency, "megabits" to maxOf(link.linkSpeed, receiving))
    }

    private fun deviceInfo(): Map<String, String> {
        val given = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
            Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)
        } else {
            null
        }
        @Suppress("DEPRECATION")
        val downloads =
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        return mapOf(
            "name" to (given ?: Build.MODEL),
            "downloadDir" to File(downloads, "Starlink").path,
        )
    }

    @Suppress("DEPRECATION")
    private fun pick(intent: Intent, request: Int, result: MethodChannel.Result) {
        val host = activity
        if (host == null || picking != null) {
            result.success(emptyList<String>())
            return
        }
        picking = result
        host.startActivityForResult(intent, request)
    }

    /** Returns `false` for answers to other plugins. */
    fun onPermission(request: Int): Boolean {
        if (request != DirectHotspot.PERMISSION_REQUEST) return false
        hotspot.onPermission()
        return true
    }

    /** Returns `false` for results of other plugins. */
    fun onPicked(request: Int, code: Int, data: Intent?): Boolean {
        if (request != PICK_FILES && request != PICK_FOLDER) return false
        val result = picking ?: return true
        picking = null
        if (code != Activity.RESULT_OK || data == null) {
            result.success(emptyList<String>())
            return true
        }
        copy(
            work = {
                if (request == PICK_FOLDER) {
                    listOfNotNull(data.data?.let(files::copyTree))
                } else {
                    addresses(data).map(files::copy)
                }
            },
            done = { paths -> result.success(paths) },
            failed = { error -> result.error("copy", "The files could not be read: $error", null) },
        )
        return true
    }

    /** Takes over what another app shared. */
    fun receiveShare(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) {
            return
        }
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
        copy(
            work = {
                val streams = addresses(intent).map(files::copy)
                if (streams.isEmpty() && text != null) listOf(files.text(text)) else streams
            },
            done = { paths ->
                shared += paths
                send("shared")
            },
            failed = {},
        )
    }

    private fun addresses(intent: Intent): List<Uri> {
        val clip = intent.clipData
        val fromClip = (0 until (clip?.itemCount ?: 0)).mapNotNull { clip?.getItemAt(it)?.uri }
        @Suppress("DEPRECATION")
        val single = intent.data ?: when (intent.action) {
            Intent.ACTION_SEND -> intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            else -> null
        }
        val found = fromClip.ifEmpty { listOfNotNull(single) }
        // A file address could point into this app's own private storage.
        return found.filter { it.scheme == "content" }
    }

    private fun copy(
        work: () -> List<String>,
        done: (List<String>) -> Unit,
        failed: (String) -> Unit,
    ) = worker.execute {
        val result = runCatching(work)
        main.post {
            result.fold(done) { failed(it.message ?: it.javaClass.simpleName) }
        }
    }
}
