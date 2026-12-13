package moe.kitsune.tv

import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import org.json.JSONObject
import java.util.Locale

/**
 * Native episode player (Media3 / ExoPlayer).
 *
 * Hardware-decoded HLS/MP4 is far smoother on TV boxes than hls.js inside a
 * WebView. The web app sends a play request (stream + subtitles + resume
 * position + intro/outro), and this activity reports progress back through
 * [PlaybackEvents] so it is saved to PocketBase by the web app.
 */
@OptIn(UnstableApi::class)
class PlayerActivity : ComponentActivity() {

    companion object {
        const val EXTRA_REQUEST = "request"
        const val EXTRA_ALLOWED_ORIGIN = "allowed_origin"
        private const val PROGRESS_INTERVAL_MS = 10_000L
        private const val TICK_MS = 500L
        private const val SEEK_STEP_MS = 10_000L
        private const val CONTROLLER_TIMEOUT_MS = 2_500
    }

    private data class Range(val start: Long, val end: Long)

    private lateinit var playerView: PlayerView
    private lateinit var skipButton: Button
    private lateinit var nextButton: Button
    private lateinit var titleBar: View
    private lateinit var toast: TextView
    private var player: ExoPlayer? = null

    private lateinit var request: JSONObject
    private var animeId = ""
    private var episodeNumber = 0
    private var hasNext = false
    private var autoSkip = true
    private var intro: Range? = null
    private var outro: Range? = null

    private val handler = Handler(Looper.getMainLooper())
    private var lastProgressSent = 0L
    private var closed = false
    private var retriedAfterError = false
    private var skippedIntro = false
    private var skippedOutro = false

    private val tick = object : Runnable {
        override fun run() {
            onTick()
            handler.postDelayed(this, TICK_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_player)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        request = runCatching { JSONObject(intent.getStringExtra(EXTRA_REQUEST) ?: "") }
            .getOrElse { finish(); return }

        // Defence in depth: the stream and subtitles must come from our server.
        val allowedOrigin = intent.getStringExtra(EXTRA_ALLOWED_ORIGIN)
        if (allowedOrigin == null || Prefs.originOf(request.optString("url")) != allowedOrigin) {
            finish()
            return
        }

        animeId = request.optString("animeId")
        episodeNumber = request.optInt("episodeNumber")
        hasNext = request.optBoolean("hasNext")
        autoSkip = request.optBoolean("autoSkip", true)
        intro = parseRange(request.optJSONObject("intro"))
        outro = parseRange(request.optJSONObject("outro"))

        playerView = findViewById(R.id.player_view)
        skipButton = findViewById(R.id.btn_skip)
        nextButton = findViewById(R.id.btn_next)
        titleBar = findViewById(R.id.title_bar)
        toast = findViewById(R.id.toast)

        findViewById<TextView>(R.id.title).text = request.optString("title")
        findViewById<TextView>(R.id.subtitle).text = request.optString("episodeLabel")

        playerView.setControllerVisibilityListener(
            PlayerView.ControllerVisibilityListener { visibility -> titleBar.visibility = visibility },
        )
        playerView.keepScreenOn = true
        // Controls get out of the way quickly, and don't pop up (and stay up)
        // on their own when playback starts, buffers or pauses.
        playerView.controllerShowTimeoutMs = CONTROLLER_TIMEOUT_MS
        playerView.controllerAutoShow = false
        applyOverscanSafeArea()

        skipButton.setOnClickListener { skipCurrentSegment() }
        nextButton.setOnClickListener { close("next") }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (playerView.isControllerFullyVisible) {
                    playerView.hideController()
                } else {
                    close("back")
                }
            }
        })

        initPlayer(allowedOrigin)
    }

    private fun parseRange(obj: JSONObject?): Range? {
        if (obj == null) return null
        val start = obj.optDouble("start", Double.NaN)
        val end = obj.optDouble("end", Double.NaN)
        if (start.isNaN() || end.isNaN() || start < 0) return null
        // end == 0 means "until the end of the video" for outros.
        if (end != 0.0 && end <= start) return null
        return Range((start * 1000).toLong(), (end * 1000).toLong())
    }

    private fun initPlayer(allowedOrigin: String) {
        val httpFactory = DefaultHttpDataSource.Factory()
            .setUserAgent("KitsuneTV/${BuildConfig.VERSION_NAME} (Android)")
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(20_000)

        // Steady buffering for TV: start fast, keep ~50s ahead.
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(15_000, 50_000, 1_500, 3_000)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        val exo = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
            .setLoadControl(loadControl)
            .setSeekBackIncrementMs(SEEK_STEP_MS)
            .setSeekForwardIncrementMs(SEEK_STEP_MS)
            .setHandleAudioBecomingNoisy(true)
            .build()
        player = exo
        playerView.player = exo

        val subtitleConfigs = buildSubtitles(allowedOrigin)
        val showSubs = request.optBoolean("showSubtitles", true) && subtitleConfigs.isNotEmpty()
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !showSubs)
            .setPreferredTextLanguage(if (showSubs) "en" else null)
            .build()

        val mediaItem = MediaItem.Builder()
            .setUri(Uri.parse(request.optString("url")))
            .setMimeType(
                if (request.optString("type") == "mp4") MimeTypes.VIDEO_MP4 else MimeTypes.APPLICATION_M3U8,
            )
            .setSubtitleConfigurations(subtitleConfigs)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(request.optString("title"))
                    .setSubtitle(request.optString("episodeLabel"))
                    .setArtworkUri(request.optString("poster").takeIf { it.isNotBlank() }?.let(Uri::parse))
                    .build(),
            )
            .build()

        val startMs = (request.optDouble("startPosition", 0.0) * 1000).toLong().coerceAtLeast(0)
        exo.setMediaItem(mediaItem, startMs)
        exo.addListener(playerListener)
        exo.playWhenReady = true
        exo.prepare()

        if (startMs > 0) {
            showToast(getString(R.string.resumed_from, formatTime(startMs)))
        }
        handler.post(tick)
    }

    private fun buildSubtitles(allowedOrigin: String): List<MediaItem.SubtitleConfiguration> {
        val arr = request.optJSONArray("subtitles") ?: return emptyList()
        val out = ArrayList<MediaItem.SubtitleConfiguration>()
        for (i in 0 until arr.length()) {
            val sub = arr.optJSONObject(i) ?: continue
            val url = sub.optString("url")
            if (Prefs.originOf(url) != allowedOrigin) continue
            val mime = when (sub.optString("type")) {
                "srt" -> MimeTypes.APPLICATION_SUBRIP
                "ass" -> MimeTypes.TEXT_SSA
                else -> MimeTypes.TEXT_VTT
            }
            val label = sub.optString("lang", "Subtitle")
            out.add(
                MediaItem.SubtitleConfiguration.Builder(Uri.parse(url))
                    .setMimeType(mime)
                    .setLabel(label)
                    .setLanguage(guessLanguageCode(label))
                    .setSelectionFlags(if (sub.optBoolean("default")) C.SELECTION_FLAG_DEFAULT else 0)
                    .setId("sub-$i")
                    .build(),
            )
        }
        return out
    }

    private fun guessLanguageCode(label: String): String? {
        val l = label.lowercase(Locale.ROOT)
        return when {
            l == "en" || l == "eng" || l.contains("english") -> "en"
            l.contains("spanish") || l.contains("español") -> "es"
            l.contains("portuguese") -> "pt"
            l.contains("french") -> "fr"
            l.contains("german") -> "de"
            l.contains("italian") -> "it"
            l.contains("arabic") -> "ar"
            l.contains("russian") -> "ru"
            l.contains("indonesian") -> "id"
            l.length in 2..3 -> l
            else -> null
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_READY) retriedAfterError = false
            if (state == Player.STATE_ENDED) {
                close(if (hasNext) "next" else "back")
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            val p = player ?: return
            // One in-place retry (resumes at the same position) for transient
            // network hiccups before asking the web app to switch provider.
            if (!retriedAfterError) {
                retriedAfterError = true
                p.prepare()
                p.play()
                return
            }
            showToast(getString(R.string.playback_error))
            close("error")
        }
    }

    /** Runs every [TICK_MS]: intro/outro skip, next button, periodic progress. */
    private fun onTick() {
        val p = player ?: return
        val pos = p.currentPosition
        val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: 0L

        val inIntro = intro?.let { pos >= it.start && pos < it.end } == true
        val outroEnd = outro?.let { if (it.end == 0L) dur else it.end } ?: 0L
        val inOutro = outro?.let { dur > 0 && pos >= it.start && pos < outroEnd } == true

        when {
            inIntro && autoSkip && !skippedIntro -> {
                skippedIntro = true
                p.seekTo(intro!!.end)
                showToast(getString(R.string.skip_intro))
            }
            inOutro && autoSkip && !skippedOutro && !hasNext -> {
                skippedOutro = true
                p.seekTo((outroEnd - 500).coerceAtLeast(0))
            }
            inIntro || inOutro -> {
                skipButton.setText(if (inIntro) R.string.skip_intro else R.string.skip_outro)
                if (skipButton.visibility != View.VISIBLE) {
                    skipButton.visibility = View.VISIBLE
                    if (!playerView.isControllerFullyVisible) skipButton.requestFocus()
                }
            }
            else -> if (skipButton.visibility == View.VISIBLE) {
                skipButton.visibility = View.GONE
                playerView.requestFocus()
            }
        }

        // Offer "Next episode" once the outro starts (or in the last 2 minutes).
        val nearEnd = dur > 0 && (inOutro || dur - pos < 120_000)
        val showNext = hasNext && nearEnd
        if (showNext && nextButton.visibility != View.VISIBLE) {
            nextButton.visibility = View.VISIBLE
            if (inOutro && autoSkip) nextButton.requestFocus()
        } else if (!showNext && nextButton.visibility == View.VISIBLE) {
            nextButton.visibility = View.GONE
        }

        val now = System.currentTimeMillis()
        if (p.isPlaying && dur > 0 && now - lastProgressSent >= PROGRESS_INTERVAL_MS) {
            lastProgressSent = now
            emit("progress", pos, dur, null)
        }
    }

    private fun skipCurrentSegment() {
        val p = player ?: return
        val pos = p.currentPosition
        val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: 0L
        intro?.let { if (pos >= it.start && pos < it.end) { p.seekTo(it.end); skippedIntro = true } }
        outro?.let {
            val end = if (it.end == 0L) dur else it.end
            if (pos >= it.start && pos < end) {
                if (hasNext) close("next") else p.seekTo((end - 500).coerceAtLeast(0))
            }
        }
        skipButton.visibility = View.GONE
        playerView.requestFocus()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val p = player
        val focusOnOverlay = skipButton.hasFocus() || nextButton.hasFocus()
        if (p != null && event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> { p.seekForward(); return true }
                KeyEvent.KEYCODE_MEDIA_REWIND -> { p.seekBack(); return true }
                KeyEvent.KEYCODE_MEDIA_NEXT -> if (hasNext) { close("next"); return true }
            }
            // Controller hidden: the remote drives playback directly.
            if (!focusOnOverlay && !playerView.isControllerFullyVisible) {
                when (event.keyCode) {
                    // Hold to seek faster: 10s steps, then 30s, then 60s.
                    KeyEvent.KEYCODE_DPAD_LEFT -> { seekBy(p, -seekStep(event)); return true }
                    KeyEvent.KEYCODE_DPAD_RIGHT -> { seekBy(p, seekStep(event)); return true }
                    // OK pauses / resumes, like every TV player.
                    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                        if (event.repeatCount == 0) {
                            if (p.isPlaying) {
                                p.pause()
                                playerView.showController()
                            } else {
                                p.play()
                                playerView.hideController()
                            }
                        }
                        return true
                    }
                    KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                        playerView.showController()
                        return true
                    }
                }
            }
        }
        // Skip / Next buttons have focus: normal focus + click handling.
        if (focusOnOverlay && event.keyCode != KeyEvent.KEYCODE_BACK) {
            return super.dispatchKeyEvent(event)
        }
        return playerView.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)
    }

    /**
     * TVs often crop the edges of the picture (overscan). Keep the time bar,
     * time labels and buttons inside the safe area Android TV recommends
     * (about 5% from each edge); the video itself stays full screen.
     */
    private fun applyOverscanSafeArea() {
        val density = resources.displayMetrics.density
        val horizontal = (48 * density).toInt()
        val vertical = (27 * density).toInt()
        for (id in intArrayOf(androidx.media3.ui.R.id.exo_bottom_bar, androidx.media3.ui.R.id.exo_progress)) {
            val view = playerView.findViewById<View>(id) ?: continue
            val lp = view.layoutParams as? ViewGroup.MarginLayoutParams ?: continue
            lp.leftMargin = horizontal
            lp.rightMargin = horizontal
            lp.bottomMargin += vertical
            view.layoutParams = lp
        }
    }

    private fun seekStep(event: KeyEvent): Long = when {
        event.repeatCount >= 20 -> 60_000L
        event.repeatCount >= 6 -> 30_000L
        else -> SEEK_STEP_MS
    }

    private fun seekBy(p: Player, deltaMs: Long) {
        val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 }
        val target = (p.currentPosition + deltaMs).coerceAtLeast(0)
        p.seekTo(if (dur != null) target.coerceAtMost(dur - 1_000) else target)
        playerView.showController() // the time bar shows where we landed
    }

    private fun emit(type: String, posMs: Long, durMs: Long, reason: String?) {
        val event = JSONObject()
            .put("type", type)
            .put("animeId", animeId)
            .put("episodeNumber", episodeNumber)
            .put("current", posMs / 1000.0)
            .put("duration", durMs / 1000.0)
        if (reason != null) event.put("reason", reason)
        PlaybackEvents.emit(event)
    }

    private fun close(reason: String) {
        if (closed) return
        closed = true
        val p = player
        if (p != null) {
            val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: 0L
            val pos = if (p.playbackState == Player.STATE_ENDED) dur else p.currentPosition
            emit("closed", pos, dur, reason)
        } else {
            emit("closed", 0, 0, reason)
        }
        setResult(RESULT_OK)
        finish()
    }

    private val hideToast = Runnable { toast.visibility = View.GONE }

    private fun showToast(text: String) {
        toast.text = text
        toast.visibility = View.VISIBLE
        handler.removeCallbacks(hideToast)
        handler.postDelayed(hideToast, 3000)
    }

    private fun formatTime(ms: Long): String {
        val total = ms / 1000
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) String.format(Locale.ROOT, "%d:%02d:%02d", h, m, s)
        else String.format(Locale.ROOT, "%02d:%02d", m, s)
    }

    override fun onStop() {
        super.onStop()
        // Home button / app switch: save the position right away.
        val p = player ?: return
        p.pause()
        val dur = p.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: return
        emit("progress", p.currentPosition, dur, null)
    }

    override fun onStart() {
        super.onStart()
        player?.play()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        if (!closed && player != null && isFinishing) close("back")
        player?.removeListener(playerListener)
        player?.release()
        player = null
        super.onDestroy()
    }
}
