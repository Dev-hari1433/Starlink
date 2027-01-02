package app.starlink.starlink_app

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants

/** Picked and shared content, which the engine reads in place. */
class Documents(private val resolver: ContentResolver) {
    class Entry(
        val address: Uri,
        val path: String,
        val size: Long,
        val modified: Long,
        val isEmptyFolder: Boolean,
    )

    /**
     * Whether the engine can read [uri] in place, at any position. Files that
     * an app fetches from the internet only while they are read cannot.
     */
    fun isReadable(uri: Uri): Boolean = runCatching {
        if (DocumentsContract.isTreeUri(uri)) return uri.authority == LOCAL_STORAGE
        resolver.openFileDescriptor(uri, "r")?.use { file ->
            val end = Os.lseek(file.fileDescriptor, 0, OsConstants.SEEK_END)
            OsConstants.S_ISREG(Os.fstat(file.fileDescriptor).st_mode) && end == file.statSize
        } == true
    }.getOrDefault(false)

    /** A file, or everything in a folder. */
    fun list(uri: Uri): List<Entry> {
        if (!DocumentsContract.isTreeUri(uri)) {
            val size = resolver.openFileDescriptor(uri, "r")?.use { it.statSize } ?: return emptyList()
            return listOf(Entry(uri, safeName(nameOf(uri)), size, modified(uri), false))
        }
        val id = DocumentsContract.getTreeDocumentId(uri)
        val root = safeName(nameOf(DocumentsContract.buildDocumentUriUsingTree(uri, id)))
        return mutableListOf<Entry>().also { addChildren(uri, id, root, it) }
    }

    private fun addChildren(tree: Uri, id: String, path: String, into: MutableList<Entry>) {
        val before = into.size
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
        val columns = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE,
            Document.COLUMN_LAST_MODIFIED,
        )
        resolver.query(children, columns, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val child = cursor.getString(0)
                val childPath = "$path/${safeName(cursor.getString(1))}"
                if (cursor.getString(2) == Document.MIME_TYPE_DIR) {
                    addChildren(tree, child, childPath, into)
                } else {
                    val uri = DocumentsContract.buildDocumentUriUsingTree(tree, child)
                    into += Entry(uri, childPath, cursor.getLong(3), cursor.getLong(4), false)
                }
            }
        }
        if (into.size == before) into += Entry(tree, path, 0, 0, true)
    }

    fun nameOf(uri: Uri): String {
        // `/tree/<id>` is the access to a folder, not the folder itself.
        val target = if (DocumentsContract.isTreeUri(uri) && uri.pathSegments.size == 2) {
            DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
        } else {
            uri
        }
        val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
        val name = resolver.query(target, columns, null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        }
        return name ?: uri.lastPathSegment ?: "file"
    }

    private fun modified(uri: Uri): Long = runCatching {
        resolver.query(uri, arrayOf(Document.COLUMN_LAST_MODIFIED), null, null, null)?.use {
            if (it.moveToFirst()) it.getLong(0) else 0
        }
    }.getOrNull() ?: 0

    companion object {
        private const val LOCAL_STORAGE = "com.android.externalstorage.documents"

        /** Another app chose the name, so it must not lead out of the folder. */
        fun safeName(name: String?): String {
            val clean = name.orEmpty().replace(Regex("[/\\\\\\p{Cntrl}]"), "_").trim()
            return if (clean.isEmpty() || clean == "." || clean == "..") "file" else clean
        }
    }
}
