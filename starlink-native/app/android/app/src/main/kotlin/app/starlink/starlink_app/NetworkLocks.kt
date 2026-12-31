package app.starlink.starlink_app

import android.content.Context
import android.net.wifi.WifiManager

/** Lets multicast packets through, which finding nearby devices depends on. */
object NetworkLocks {
    private val holders = mutableSetOf<String>()
    private var lock: WifiManager.MulticastLock? = null

    @Synchronized
    fun holdDiscovery(context: Context, holder: String) {
        holders += holder
        if (lock != null) return
        val wifi = context.applicationContext.getSystemService(WifiManager::class.java) ?: return
        lock = wifi.createMulticastLock("starlink:discovery").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    @Synchronized
    fun releaseDiscovery(holder: String) {
        holders -= holder
        if (holders.isNotEmpty()) return
        lock?.release()
        lock = null
    }
}
