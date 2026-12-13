package moe.kitsune.tv

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject

/**
 * Hosts the Kitsune web app in a WebView tuned for TV and bridges it to the
 * native player. Everything account-related (login, bookmarks, watch progress)
 * stays in the web app and its PocketBase backend; this shell only adds what a
 * browser can't do well on a TV.
 */
class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var splash: View
    private lateinit var errorPanel: View
    private lateinit var errorDetail: TextView
    private lateinit var fullscreenContainer: FrameLayout

    private var serverUrl: String? = null
    private var pageReady = false
    private var nativePlayerActive = false
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var lastBackPress = 0L
    private lateinit var updater: Updater

    private val queuedEvents = ArrayList<JSONObject>()
    private val eventListener: (JSONObject) -> Unit = { event -> deliverToWeb(event) }

    private val settingsLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val url = Prefs.serverUrl(this)
            if (url == null) {
                finish() // first run and the user backed out
            } else if (url != serverUrl) {
                loadServer(url)
                updater.check(url)
            } else if (result.resultCode == SettingsActivity.RESULT_CHECK_UPDATES) {
                updater.check(url, manual = true)
            }
        }

    private val playerLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            // The "closed" event has already been delivered through PlaybackEvents.
            nativePlayerActive = false
            webView.requestFocus()
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        webView = findViewById(R.id.webview)
        splash = findViewById(R.id.splash)
        errorPanel = findViewById(R.id.error_panel)
        errorDetail = findViewById(R.id.error_detail)
        fullscreenContainer = findViewById(R.id.fullscreen_container)

        findViewById<Button>(R.id.btn_retry).setOnClickListener { reload() }
        findViewById<Button>(R.id.btn_settings).setOnClickListener { openSettings() }

        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = handleBack()
        })

        PlaybackEvents.attach(eventListener)
        updater = Updater(this)

        val url = Prefs.serverUrl(this)
        if (url == null) {
            openSettings()
        } else if (savedInstanceState == null || !restoreWebView(savedInstanceState)) {
            loadServer(url)
        } else {
            serverUrl = url
        }
        // Each cold start asks the server whether a newer app is available.
        if (url != null && savedInstanceState == null) updater.check(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.setBackgroundColor(Color.parseColor("#121212"))
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        // The page draws its own focus rings; Android's grey overlay over the
        // whole WebView only gets in the way.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.defaultFocusHighlightEnabled = false
        }
        webView.isFocusable = true
        webView.isFocusableInTouchMode = true
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true // PocketBase auth + local progress mirror
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
            // The page asks for a 1280px-wide layout in the TV app; these make
            // the WebView honour it and scale it to the screen.
            loadWithOverviewMode = true
            useWideViewPort = true
            // Keep the layout stable if the system font size was changed.
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            // Lets the web app detect the TV app even before the bridge is read.
            userAgentString = "$userAgentString KitsuneTV/${BuildConfig.VERSION_NAME}"
        }

        webView.addJavascriptInterface(KitsuneBridge(this), "KitsuneNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                val scheme = url.scheme ?: return true
                if (scheme != "http" && scheme != "https") return true // intent:, mailto:, etc.
                // Stay inside the Kitsune server; other origins (OAuth, external
                // links) are allowed to load in place so login flows still work.
                return false
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                pageReady = false
            }

            override fun onPageFinished(view: WebView, url: String?) {
                pageReady = true
                splash.visibility = View.GONE
                flushQueuedEvents()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (request.isForMainFrame) {
                    showError("${error.description} (${request.url.host})")
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            // Fullscreen for HTML5 video (fallback player iframe).
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (customView != null) {
                    callback.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                fullscreenContainer.addView(view)
                fullscreenContainer.visibility = View.VISIBLE
                webView.visibility = View.INVISIBLE
                view.requestFocus()
            }

            override fun onHideCustomView() = exitFullscreen()

            // Avoid the grey "play" placeholder WebView draws for <video> posters.
            override fun getDefaultVideoPoster(): Bitmap =
                Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
        }
    }

    private fun loadServer(url: String) {
        serverUrl = url
        errorPanel.visibility = View.GONE
        splash.visibility = View.VISIBLE
        webView.loadUrl(url)
        webView.requestFocus()
    }

    private fun reload() {
        val url = serverUrl ?: Prefs.serverUrl(this) ?: return openSettings()
        errorPanel.visibility = View.GONE
        splash.visibility = View.VISIBLE
        if (webView.url.isNullOrBlank()) webView.loadUrl(url) else webView.reload()
    }

    private fun showError(detail: String) {
        splash.visibility = View.GONE
        errorDetail.text = detail
        errorPanel.visibility = View.VISIBLE
        findViewById<Button>(R.id.btn_retry).requestFocus()
    }

    fun openSettings() {
        settingsLauncher.launch(Intent(this, SettingsActivity::class.java))
    }

    /** Called by the web app (through [KitsuneBridge]) to play an episode natively. */
    fun launchNativePlayer(requestJson: String) {
        val request = runCatching { JSONObject(requestJson) }.getOrNull() ?: return
        // Only play streams served by the configured Kitsune server: the bridge is
        // visible to every frame, so never let third-party content start playback.
        val serverOrigin = Prefs.originOf(serverUrl)
        val streamOrigin = Prefs.originOf(request.optString("url"))
        if (serverOrigin == null || serverOrigin != streamOrigin) {
            Toast.makeText(this, R.string.blocked_url, Toast.LENGTH_LONG).show()
            return
        }
        nativePlayerActive = true
        playerLauncher.launch(
            Intent(this, PlayerActivity::class.java)
                .putExtra(PlayerActivity.EXTRA_REQUEST, request.toString())
                .putExtra(PlayerActivity.EXTRA_ALLOWED_ORIGIN, serverOrigin),
        )
    }

    private fun deliverToWeb(event: JSONObject) {
        if (!pageReady) {
            queuedEvents.add(event)
            return
        }
        val js = "window.dispatchEvent(new CustomEvent('kitsune-native',{detail:$event}));"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun flushQueuedEvents() {
        if (queuedEvents.isEmpty()) return
        val events = ArrayList(queuedEvents)
        queuedEvents.clear()
        // Give the web app a moment to hydrate and register its listeners.
        webView.postDelayed({ events.forEach(::deliverToWeb) }, 1500)
    }

    private fun exitFullscreen() {
        val view = customView ?: return
        fullscreenContainer.removeView(view)
        fullscreenContainer.visibility = View.GONE
        webView.visibility = View.VISIBLE
        customView = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        webView.requestFocus()
    }

    private fun handleBack() {
        when {
            customView != null -> exitFullscreen()
            errorPanel.visibility == View.VISIBLE -> finish()
            // Let the page use Back first: close a dialog/menu, stop typing.
            pageReady -> webView.evaluateJavascript(
                "(function(){try{return !!(window.__kitsuneTvBack&&window.__kitsuneTvBack());}catch(e){return false;}})()",
            ) { handled -> if (handled != "true") navigateBack() }
            else -> navigateBack()
        }
    }

    private fun navigateBack() {
        when {
            webView.canGoBack() -> webView.goBack()
            SystemClock.elapsedRealtime() - lastBackPress < 2000 -> finish()
            else -> {
                lastBackPress = SystemClock.elapsedRealtime()
                Toast.makeText(this, R.string.exit_confirm, Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        when (keyCode) {
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS -> {
                openSettings()
                return true
            }
            // Seek keys for in-page players (web ArtPlayer).
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND -> {
                val delta = if (keyCode == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) 10 else -10
                webView.evaluateJavascript(
                    "(function(){var v=document.querySelector('video');if(v)v.currentTime=Math.max(0,v.currentTime+($delta));})();",
                    null,
                )
                return true
            }
            // Media keys for in-page players (web ArtPlayer / fallback iframe).
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
            KeyEvent.KEYCODE_MEDIA_PLAY,
            KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                webView.evaluateJavascript(
                    "(function(){var v=document.querySelector('video');if(!v)return;" +
                        "if(v.paused)v.play();else v.pause();})();",
                    null,
                )
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        webView.resumeTimers()
        updater.onResume()
        // Coming back after a long time (TV apps are rarely closed): check again.
        if (!nativePlayerActive) updater.check(serverUrl)
    }

    override fun onPause() {
        // Keep JS running while our own player is in front so progress events
        // reach PocketBase; otherwise pause the page to save resources.
        if (!nativePlayerActive) {
            webView.onPause()
        }
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    private fun restoreWebView(state: Bundle): Boolean {
        val restored = webView.restoreState(state) != null
        if (restored) splash.visibility = View.GONE
        return restored
    }

    override fun onDestroy() {
        PlaybackEvents.detach(eventListener)
        updater.onDestroy()
        webView.apply {
            stopLoading()
            removeJavascriptInterface("KitsuneNative")
            destroy()
        }
        super.onDestroy()
    }
}
