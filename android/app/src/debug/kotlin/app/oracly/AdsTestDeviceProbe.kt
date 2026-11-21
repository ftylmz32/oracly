package app.oracly

import android.content.Context
import com.google.android.gms.ads.AdRequest
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Debug only. Asks the Mobile Ads SDK whether this device and Android user
 * profile receive test ads under the current RequestConfiguration. The
 * Flutter side requests the real QA unit only after this returns true.
 */
object AdsTestDeviceProbe {
    fun register(engine: FlutterEngine, context: Context) {
        MethodChannel(engine.dartExecutor.binaryMessenger, "oracly/ads_test_device")
            .setMethodCallHandler { call, result ->
                if (call.method != "isTestDevice") {
                    result.notImplemented()
                    return@setMethodCallHandler
                }
                val confirmed = try {
                    AdRequest.Builder().build().isTestDevice(context.applicationContext)
                } catch (_: Throwable) {
                    false
                }
                result.success(confirmed)
            }
    }
}
