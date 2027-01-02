package app.starlink.starlink_app

import android.content.Context
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.embedding.engine.dart.DartExecutor

/**
 * Owns the one Flutter engine of the process. It outlives the activity, so
 * transfers go on after the app is swiped away while the service runs.
 */
object FlutterHost {
    private var engine: FlutterEngine? = null

    fun engine(context: Context): FlutterEngine =
        engine ?: FlutterEngine(context.applicationContext).also { created ->
            engine = created
            NativeBridge.prepare(context)
            StarlinkChannel.attach(context.applicationContext, created.dartExecutor.binaryMessenger)
            created.dartExecutor.executeDartEntrypoint(
                DartExecutor.DartEntrypoint.createDefault(),
            )
        }
}
