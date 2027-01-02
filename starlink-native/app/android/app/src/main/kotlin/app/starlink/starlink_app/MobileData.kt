package app.starlink.starlink_app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * Keeps mobile data up next to Wi-Fi while a transfer wants both. The system
 * goes on using Wi-Fi for everything else.
 */
class MobileData(context: Context, private val onChange: (Long?) -> Unit) {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private var callback: ConnectivityManager.NetworkCallback? = null

    fun request(wanted: Boolean) {
        val running = callback
        if (wanted == (running != null)) return
        if (running != null) {
            callback = null
            manager.unregisterNetworkCallback(running)
            return onChange(null)
        }
        val next = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                // Without Wi-Fi, everything goes over mobile data already.
                val usual = manager.getNetworkCapabilities(manager.activeNetwork)
                val isOnWifi = usual?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == false
                onChange(if (isOnWifi) network.networkHandle else null)
            }

            override fun onLost(network: Network) = onChange(null)
        }
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        try {
            manager.requestNetwork(request, next)
            callback = next
        } catch (error: RuntimeException) {
            // Some work profiles forbid it. Wi-Fi alone goes on.
            onChange(null)
        }
    }
}
