package app.starlink.starlink_app

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.util.UUID

/**
 * Hands picked and shared content to the engine. Files on this device are read
 * in place. Only what another app fetches from the internet while it is read
 * needs a copy, which goes away with the transfer.
 */
class OutgoingFiles(context: Context) {
    private val resolver = context.contentResolver
    private val documents = Documents(resolver)
    private val root = File(context.cacheDir, "outgoing")

    /** What earlier versions and earlier runs left behind. */
    fun clear() {
        root.deleteRecursively()
    }

    /** Deletes the copy behind [path]. Anything else stays. */
    fun release(path: String) {
        val folder = File(path).parentFile ?: return
        if (folder.parentFile == root) folder.deleteRecursively()
    }

    /** What Dart needs to show and send it. */
    fun prepare(uri: Uri): Map<String, Any?> {
        val name = Documents.safeName(documents.nameOf(uri))
        if (documents.isReadable(uri)) {
            val isFile = !DocumentsContract.isTreeUri(uri)
            val size = if (isFile) documents.list(uri).firstOrNull()?.size else null
            return mapOf("path" to uri.toString(), "label" to name, "size" to size, "copy" to false)
        }
        val folder = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
        val target = File(folder, name)
        try {
            if (DocumentsContract.isTreeUri(uri)) {
                copyTree(uri, folder)
            } else {
                copy(uri, target)
            }
        } catch (error: Exception) {
            folder.deleteRecursively()
            throw error
        }
        val size = if (target.isFile) target.length() else null
        return mapOf("path" to target.path, "label" to name, "size" to size, "copy" to true)
    }

    private fun copyTree(tree: Uri, folder: File) {
        for (entry in documents.list(tree)) {
            val target = File(folder, entry.path)
            if (entry.isEmptyFolder) {
                target.mkdirs()
            } else {
                target.parentFile?.mkdirs()
                copy(entry.address, target)
            }
        }
    }

    private fun copy(uri: Uri, target: File) {
        val input = resolver.openInputStream(uri) ?: throw java.io.IOException("cannot open $uri")
        input.use { source -> target.outputStream().use { source.copyTo(it, 1 shl 20) } }
    }
}
