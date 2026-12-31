package app.starlink.starlink_app

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import java.io.File
import java.util.UUID

/**
 * Copies picked or shared content into the app's cache. The engine reads plain
 * files from several threads, which content addresses do not allow.
 */
class OutgoingFiles(private val context: Context) {
    private val root = File(context.cacheDir, "outgoing")

    /** Copies from earlier runs. No transfer can still need them. */
    fun clear() {
        root.deleteRecursively()
    }

    fun copy(uri: Uri): String {
        val target = File(newDir(), safeName(displayName(uri)))
        copyTo(uri, target)
        return target.path
    }

    fun text(text: String): String {
        val target = File(newDir(), "Shared text.txt")
        target.writeText(text)
        return target.path
    }

    fun copyTree(tree: Uri): String {
        val id = DocumentsContract.getTreeDocumentId(tree)
        val document = DocumentsContract.buildDocumentUriUsingTree(tree, id)
        val target = File(newDir(), safeName(displayName(document)))
        copyChildren(tree, id, target)
        return target.path
    }

    private fun copyChildren(tree: Uri, parentId: String, target: File) {
        target.mkdirs()
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        val columns = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE,
        )
        context.contentResolver.query(children, columns, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                val child = File(target, safeName(cursor.getString(1)))
                if (cursor.getString(2) == Document.MIME_TYPE_DIR) {
                    copyChildren(tree, id, child)
                } else {
                    copyTo(DocumentsContract.buildDocumentUriUsingTree(tree, id), child)
                }
            }
        }
    }

    private fun copyTo(uri: Uri, target: File) {
        val input = context.contentResolver.openInputStream(uri)
            ?: throw java.io.IOException("cannot open $uri")
        input.use { source -> target.outputStream().use { source.copyTo(it, 1 shl 20) } }
    }

    private fun displayName(uri: Uri): String {
        val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
        val name = context.contentResolver.query(uri, columns, null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        }
        return name ?: uri.lastPathSegment ?: "file"
    }

    private fun newDir() = File(root, UUID.randomUUID().toString()).apply { mkdirs() }

    /** Another app chose the name, so it must not lead out of the folder. */
    private fun safeName(name: String?): String {
        val clean = name.orEmpty().replace(Regex("[/\\\\\\u0000]"), "_").trim()
        return if (clean.isEmpty() || clean == "." || clean == "..") "file" else clean
    }
}
