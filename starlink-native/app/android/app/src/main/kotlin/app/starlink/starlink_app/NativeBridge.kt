package app.starlink.starlink_app

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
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
            val uri = mediaUri(resolver, path) ?: return -1
            resolver.openFileDescriptor(uri, "rw")?.detachFd() ?: -1
        } catch (error: Exception) {
            Log.i("starlink", "no direct way to the file: $error")
            -1
        }
    }

    /** The media store's address of a file in shared storage. */
    fun mediaUri(resolver: ContentResolver, path: String): Uri? {
        val id = resolver.query(
            MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL),
            arrayOf(MediaStore.MediaColumns._ID),
            "${MediaStore.MediaColumns.DATA} = ?",
            arrayOf(path),
            null,
        )?.use { if (it.moveToFirst()) it.getLong(0) else null } ?: return null
        return MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL, id)
    }

    /** Opens picked or shared content for reading. Returns -1 if that fails. */
    @Keep
    @JvmStatic
    fun openDocument(address: String): Int = try {
        app?.contentResolver?.openFileDescriptor(Uri.parse(address), "r")?.detachFd() ?: -1
    } catch (error: Exception) {
        Log.w("starlink", "cannot open what was picked: $error")
        -1
    }

    /**
     * What is behind an address, one line per entry: `f` for a file or `d` for
     * an empty folder, size, time, address and path, separated by tabs. Empty
     * if it cannot be read.
     */
    @Keep
    @JvmStatic
    fun listDocuments(address: String): String = try {
        val documents = app?.let { Documents(it.contentResolver) }
        documents?.list(Uri.parse(address)).orEmpty().joinToString("\n") {
            val kind = if (it.isEmptyFolder) "d" else "f"
            listOf(kind, it.size, it.modified, it.address, it.path).joinToString("\t")
        }
    } catch (error: Exception) {
        Log.w("starlink", "cannot list what was picked: $error")
        ""
    }

    @JvmStatic
    private external fun install(context: Context)
}
