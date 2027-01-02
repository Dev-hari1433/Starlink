package app.starlink.starlink_app

import android.content.Context
import android.os.Build
import android.provider.MediaStore
import android.util.Log
import androidx.annotation.Keep

/** Gives the Rust engine access to Android's network settings. */
object NativeBridge {
    private var installed = false
    private var app: Context? = null

    /** Must run before the engine starts. */
    @Synchronized
    fun prepare(context: Context) {
        if (installed) return
        System.loadLibrary("starlink_ffi")
        app = context.applicationContext
        install(context.applicationContext)
        installed = true
    }

    /**
     * Opens a file in shared storage that Starlink has created, below the layer
     * that makes writing through its path slow. Returns -1 if Android refuses.
     * The engine calls this from its own threads.
     */
    @Keep
    @JvmStatic
    fun openPart(path: String): Int {
        val resolver = app?.contentResolver ?: return -1
        // Older versions have no such layer.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return -1
        return try {
            val files = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
            val id = resolver.query(
                files,
                arrayOf(MediaStore.MediaColumns._ID),
                "${MediaStore.MediaColumns.DATA} = ?",
                arrayOf(path),
                null,
            )?.use { if (it.moveToFirst()) it.getLong(0) else null } ?: return -1
            val uri = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL, id)
            resolver.openFileDescriptor(uri, "rw")?.detachFd() ?: -1
        } catch (error: Exception) {
            Log.i("starlink", "no direct way to the file: $error")
            -1
        }
    }

    @JvmStatic
    private external fun install(context: Context)
}
