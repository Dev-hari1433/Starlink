package app.starlink.starlink_app

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine

class MainActivity : FlutterActivity() {
    override fun provideFlutterEngine(context: Context): FlutterEngine = FlutterHost.engine(context)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        StarlinkChannel.activity = this
        // From Android 11 on, an app may write its own files to Downloads.
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q &&
            checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), 1)
        }
        if (savedInstanceState == null) StarlinkChannel.receiveShare(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        StarlinkChannel.receiveShare(intent)
    }

    override fun onStart() {
        super.onStart()
        NetworkLocks.holdDiscovery(this, "activity")
    }

    override fun onStop() {
        NetworkLocks.releaseDiscovery("activity")
        super.onStop()
    }

    override fun onDestroy() {
        if (StarlinkChannel.activity === this) StarlinkChannel.activity = null
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        if (!StarlinkChannel.onPermission(requestCode)) {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        }
    }

    @Deprecated("The replacement needs an androidx activity, which FlutterActivity is not")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (!StarlinkChannel.onPicked(requestCode, resultCode, data)) {
            @Suppress("DEPRECATION")
            super.onActivityResult(requestCode, resultCode, data)
        }
    }
}
