package app.oracly

import android.content.Context
import io.flutter.embedding.engine.FlutterEngine

/** Release: no probe channel. The Dart side treats that as "not a test device". */
object AdsTestDeviceProbe {
    @Suppress("UNUSED_PARAMETER")
    fun register(engine: FlutterEngine, context: Context) = Unit
}
