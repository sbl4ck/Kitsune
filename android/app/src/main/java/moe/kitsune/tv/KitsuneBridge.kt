package moe.kitsune.tv

import android.webkit.JavascriptInterface

/**
 * Exposed to the web app as `window.KitsuneNative`. Methods are called on a
 * WebView background thread, so everything hops to the UI thread.
 */
class KitsuneBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun play(requestJson: String) {
        activity.runOnUiThread { activity.launchNativePlayer(requestJson) }
    }

    @JavascriptInterface
    fun getVersion(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun openSettings() {
        activity.runOnUiThread { activity.openSettings() }
    }

    @JavascriptInterface
    fun exitApp() {
        activity.runOnUiThread { activity.finish() }
    }
}
