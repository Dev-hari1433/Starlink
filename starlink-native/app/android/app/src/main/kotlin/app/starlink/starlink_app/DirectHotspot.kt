package app.starlink.starlink_app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.wifi.SoftApConfiguration
import android.net.wifi.WifiManager
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.SparseIntArray
import androidx.annotation.RequiresApi
import java.security.SecureRandom

/**
 * A Wi-Fi network of the phone's own, without internet, for one computer to
 * join. Files then cross the air once instead of twice, and on 5 GHz wherever
 * the phone can: the router is left out.
 *
 * Android lets apps choose the band of a local hotspot only from version 16 on.
 * From version 10 on, a Wi-Fi Direct group does the same job, and a computer
 * joins it like any other network.
 */
class DirectHotspot(private val context: Context) {
    class Network(val name: String, val password: String, val frequency: Int)

    fun interface Answer {
        /** Either a network, or what went wrong in words for people. */
        fun give(network: Network?, problem: String?)
    }

    companion object {
        const val PERMISSION_REQUEST = 4713
        private const val GROUP_CHECKS = 40
        private const val GROUP_CHECK_MS = 250L
        private const val GIGAHERTZ_5 = 5000
        private const val GIGAHERTZ_2 = 2400
        private const val LETTERS = "abcdefghjkmnpqrstuvwxyz23456789"

        private val needed: Array<String>
            get() = when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                    arrayOf(Manifest.permission.NEARBY_WIFI_DEVICES)
                else -> arrayOf(
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION,
                )
            }
    }

    private val main = Handler(Looper.getMainLooper())
    private val wifi = context.getSystemService(WifiManager::class.java)
    private val direct = context.getSystemService(WifiP2pManager::class.java)
    private var reservation: WifiManager.LocalOnlyHotspotReservation? = null
    private var group: WifiP2pManager.Channel? = null
    private var waiting: Answer? = null

    /** Changes with every start and stop, so that late answers are ignored. */
    private var attempt = 0

    /** Android may end the hotspot by itself, such as when Wi-Fi goes off. */
    var onEnded: () -> Unit = {}

    fun start(activity: Activity?, answer: Answer) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return answer.give(null, "This needs Android 8 or newer.")
        }
        stop()
        val missing = needed.filter {
            context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) return open(answer)
        if (activity == null) return answer.give(null, "Open Starlink and try again.")
        waiting = answer
        activity.requestPermissions(missing.toTypedArray(), PERMISSION_REQUEST)
    }

    /** The person has answered the question for the permission. */
    fun onPermission() {
        val answer = waiting ?: return
        waiting = null
        if (context.checkSelfPermission(needed.first()) == PackageManager.PERMISSION_GRANTED) {
            open(answer)
        } else {
            answer.give(
                null,
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    "Allow Starlink to use nearby devices, then try again."
                } else {
                    "Allow Starlink the precise location, then try again. Android asks for it " +
                        "before any app may start a hotspot."
                },
            )
        }
    }

    fun stop() {
        attempt++
        waiting = null
        reservation?.close()
        reservation = null
        group?.let { channel ->
            direct?.removeGroup(channel, null)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) channel.close()
        }
        group = null
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun open(answer: Answer) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU && !isLocationOn()) {
            return answer.give(
                null,
                "Turn on Location in the quick settings, then try again. Android needs it " +
                    "for a hotspot.",
            )
        }
        val ways = buildList<(Answer) -> Unit> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) add { openChosen(it) }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) add { openGroup(it) }
            add { openPlain(it) }
        }
        tryNext(ways, attempt, answer)
    }

    /** Takes the first way that works. The last one says what is wrong. */
    private fun tryNext(ways: List<(Answer) -> Unit>, started: Int, answer: Answer) {
        val next = Answer { network, problem ->
            when {
                started != attempt -> Unit
                network == null && ways.size > 1 -> tryNext(ways.drop(1), started, answer)
                else -> answer.give(network, problem)
            }
        }
        ways.first().invoke(next)
    }

    private fun isLocationOn(): Boolean {
        val manager = context.getSystemService(LocationManager::class.java) ?: return true
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            manager.isLocationEnabled
        } else {
            manager.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
        }
    }

    @RequiresApi(Build.VERSION_CODES.BAKLAVA)
    @SuppressLint("MissingPermission")
    private fun openChosen(answer: Answer) = guarded(answer) {
        val manager = wifi ?: return@guarded answer.give(null, "This device has no Wi-Fi.")
        if (!manager.is5GHzBandSupported) return@guarded answer.give(null, "No 5 GHz")
        // Any channel of the band.
        val channels = SparseIntArray().apply { put(SoftApConfiguration.BAND_5GHZ, 0) }
        manager.startLocalOnlyHotspotWithConfiguration(
            SoftApConfiguration.Builder().setChannels(channels).build(),
            context.mainExecutor,
            callback(answer),
        )
    }

    @RequiresApi(Build.VERSION_CODES.O)
    @SuppressLint("MissingPermission")
    private fun openPlain(answer: Answer) = guarded(answer) {
        val manager = wifi ?: return@guarded answer.give(null, "This device has no Wi-Fi.")
        manager.startLocalOnlyHotspot(callback(answer), main)
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun callback(answer: Answer): WifiManager.LocalOnlyHotspotCallback {
        val started = attempt
        return object : WifiManager.LocalOnlyHotspotCallback() {
            override fun onStarted(result: WifiManager.LocalOnlyHotspotReservation) {
                if (started != attempt) return result.close()
                reservation = result
                val network = describe(result)
                answer.give(network, if (network == null) "Android gave no password." else null)
            }

            override fun onStopped() {
                if (started == attempt) ended()
            }

            override fun onFailed(reason: Int) = answer.give(
                null,
                when (reason) {
                    ERROR_INCOMPATIBLE_MODE ->
                        "Turn off the phone's own hotspot or tethering, then try again."
                    ERROR_TETHERING_DISALLOWED -> "This phone does not allow hotspots."
                    ERROR_NO_CHANNEL -> "No free Wi-Fi channel. Try again in a moment."
                    else -> "Android could not start the hotspot. Turn Wi-Fi off and on, " +
                        "then try again."
                },
            )
        }
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun describe(result: WifiManager.LocalOnlyHotspotReservation): Network? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val chosen = result.softApConfiguration
            @Suppress("DEPRECATION")
            val name = chosen.ssid ?: return null
            val channels = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                chosen.channels
            } else {
                SparseIntArray()
            }
            val isFast = channels.indexOfKey(SoftApConfiguration.BAND_5GHZ) >= 0 &&
                channels.size() == 1
            // Android decides on the band when it is not asked, usually 2.4 GHz.
            val frequency = when {
                isFast -> GIGAHERTZ_5
                channels.size() == 0 -> 0
                else -> GIGAHERTZ_2
            }
            return Network(name, chosen.passphrase.orEmpty(), frequency)
        }
        @Suppress("DEPRECATION")
        val old = result.wifiConfiguration ?: return null
        @Suppress("DEPRECATION")
        return Network(old.SSID.trim('"'), old.preSharedKey.orEmpty().trim('"'), 0)
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    @SuppressLint("MissingPermission")
    private fun openGroup(answer: Answer) = guarded(answer) {
        val manager = direct ?: return@guarded answer.give(null, "No Wi-Fi Direct")
        val started = attempt
        val channel = manager.initialize(context, Looper.getMainLooper()) {
            if (started == attempt) ended()
        } ?: return@guarded answer.give(null, "No Wi-Fi Direct")
        val random = SecureRandom()
        fun letters(count: Int) =
            (1..count).map { LETTERS[random.nextInt(LETTERS.length)] }.joinToString("")
        // The start of the name is required for Wi-Fi Direct.
        val name = "DIRECT-${letters(2)}-Starlink"
        val password = letters(10)
        val config = WifiP2pConfig.Builder()
            .setNetworkName(name)
            .setPassphrase(password)
            .setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_5GHZ)
            .build()
        group = channel
        fun failed() {
            if (started == attempt) {
                manager.removeGroup(channel, null)
                channel.close()
                group = null
            }
            answer.give(null, "Wi-Fi Direct is busy.")
        }
        manager.createGroup(channel, config, object : WifiP2pManager.ActionListener {
            override fun onSuccess() = wait(GROUP_CHECKS)

            override fun onFailure(reason: Int) = failed()

            /** The group takes a second or two to appear. */
            fun wait(checks: Int) {
                if (started != attempt) return
                manager.requestGroupInfo(channel) { found ->
                    when {
                        started != attempt -> Unit
                        found?.isGroupOwner == true && found.networkName == name ->
                            answer.give(Network(name, password, found.frequency), null)
                        checks == 0 -> failed()
                        else -> main.postDelayed({ wait(checks - 1) }, GROUP_CHECK_MS)
                    }
                }
            }
        })
    }

    private fun ended() {
        stop()
        onEnded()
    }

    /** Phone makers change what these calls throw. */
    private inline fun guarded(answer: Answer, work: () -> Unit) = try {
        work()
    } catch (error: RuntimeException) {
        answer.give(null, "Android refused the hotspot: ${error.message}")
    }
}
