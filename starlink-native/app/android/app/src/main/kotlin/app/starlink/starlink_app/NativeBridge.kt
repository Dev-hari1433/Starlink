package app.starlink.starlink_app

import android.content.Context

/** Gives the Rust engine access to Android's network settings. */
object NativeBridge {
    private var installed = false

    /** Must run before the engine starts. */
    @Synchronized
    fun prepare(context: Context) {
        if (installed) return
        System.loadLibrary("starlink_ffi")
        install(context.applicationContext)
        installed = true
    }

    @JvmStatic
    private external fun install(context: Context)
}
