package app.starlink.starlink_app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.Settings
import java.io.File
import java.util.UUID

/** The folder for received files, which the engine writes to by its path. */
object SaveFolder {
    private const val LOCAL_STORAGE = "com.android.externalstorage.documents"

    /** The path of a folder that the person picked, or `null` if it has none. */
    fun pathOf(tree: Uri): File? {
        if (tree.authority != LOCAL_STORAGE) return null
        val (volume, path) = DocumentsContract.getTreeDocumentId(tree).split(":", limit = 2)
            .let { it[0] to it.getOrElse(1) { "" } }
        @Suppress("DEPRECATION")
        val root = when (volume) {
            "primary" -> Environment.getExternalStorageDirectory()
            "home" -> Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
            else -> File("/storage/$volume")
        }
        return if (path.isEmpty()) root else File(root, path)
    }

    /** Files of every kind can be saved here right now. */
    fun isWritable(folder: File): Boolean = runCatching {
        folder.mkdirs()
        val probe = File(folder, "starlink-${UUID.randomUUID()}.part")
        probe.createNewFile() && probe.delete()
    }.getOrDefault(false)

    /** Asks for access to folders other than Download and Documents. */
    fun accessRequest(context: Context): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.parse("package:${context.packageName}"),
            )
        } else {
            null
        }

    /** Shows [folder] in the system's file manager. */
    fun open(context: Context, folder: File): Boolean {
        @Suppress("DEPRECATION")
        val primary = Environment.getExternalStorageDirectory().path + "/"
        val path = folder.path
        val id = when {
            path.startsWith(primary) -> "primary:" + path.removePrefix(primary)
            path.startsWith("/storage/") -> path.removePrefix("/storage/").replaceFirst("/", ":")
            else -> return false
        }
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(
                DocumentsContract.buildDocumentUri(LOCAL_STORAGE, id),
                DocumentsContract.Document.MIME_TYPE_DIR,
            )
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return runCatching { context.startActivity(intent) }.isSuccess
    }
}
