# Keep the JavaScript bridge methods callable from the WebView.
-keepclassmembers class moe.kitsune.tv.KitsuneBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
