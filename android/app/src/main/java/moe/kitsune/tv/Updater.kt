package moe.kitsune.tv

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * Self-update from the Kitsune server.
 *
 * The server's `/apk/version` says which Kitsune TV version it offers (the
 * newest APK in the image, a mounted folder, or the GitHub branch). When that
 * is newer than this app, ask to update, download `/apk` and hand it to the
 * system installer. Same signing key, so the update keeps all settings.
 */
class Updater(private val activity: Activity) {

    private val main = Handler(Looper.getMainLooper())
    private var checking = false
    private var dialog: AlertDialog? = null
    @Volatile private var cancelDownload = false

    /** APK waiting for the "install unknown apps" permission. */
    private var pendingInstall: File? = null

    /**
     * Checks the server for a newer app. Automatic checks are rate-limited and
     * respect "Later"; [manual] checks always run and report "up to date".
     */
    fun check(serverUrl: String?, manual: Boolean = false) {
        if (BuildConfig.DEBUG && !manual) return // debug builds have another package name
        val origin = Prefs.originOf(serverUrl) ?: return
        if (checking || dialog?.isShowing == true) return
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (!manual) {
            if (now < prefs.getLong(KEY_SNOOZE_UNTIL, 0)) return
            if (now - prefs.getLong(KEY_LAST_CHECK, 0) < CHECK_INTERVAL_MS) return
        }
        checking = true
        if (manual) toast(activity.getString(R.string.update_checking))
        thread(name = "kitsune-update-check", isDaemon = true) {
            val offer = runCatching { fetchOffer(origin) }
            main.post {
                checking = false
                if (!isAlive()) return@post
                prefs.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
                val result = offer.getOrNull()
                when {
                    offer.isFailure -> if (manual) toast(activity.getString(R.string.update_check_failed))
                    result == null -> if (manual) toast(activity.getString(R.string.update_none, currentVersion()))
                    else -> offerUpdate(origin, result)
                }
            }
        }
    }

    /** Call from the activity's onResume: finishes an install held up by the permission prompt. */
    fun onResume() {
        val apk = pendingInstall ?: return
        if (canInstall()) {
            pendingInstall = null
            launchInstaller(apk)
        }
    }

    fun onDestroy() {
        cancelDownload = true
        dialog?.dismiss()
        dialog = null
    }

    private data class Offer(val version: String, val size: Long)

    /** The server's offer when it is newer than this app, else null. */
    private fun fetchOffer(origin: String): Offer? {
        val conn = (URL("$origin/apk/version").openConnection() as HttpURLConnection).apply {
            connectTimeout = 8_000
            readTimeout = 8_000
            setRequestProperty("Accept", "application/json")
        }
        try {
            if (conn.responseCode != 200) throw IllegalStateException("HTTP ${conn.responseCode}")
            val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val version = json.optString("version").takeIf { it.isNotBlank() && it != "null" }
                ?: return null
            if (compareVersions(version, currentVersion()) <= 0) return null
            return Offer(version, json.optLong("size", 0))
        } finally {
            conn.disconnect()
        }
    }

    private fun offerUpdate(origin: String, offer: Offer) {
        val sizeMb = if (offer.size > 0) " (%.1f MB)".format(offer.size / 1048576.0) else ""
        dialog = AlertDialog.Builder(activity, DIALOG_THEME)
            .setTitle(activity.getString(R.string.update_title, offer.version))
            .setMessage(activity.getString(R.string.update_message, currentVersion(), offer.version) + sizeMb)
            .setPositiveButton(R.string.update_now) { _, _ -> download(origin, offer) }
            .setNegativeButton(R.string.update_later) { _, _ ->
                activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(KEY_SNOOZE_UNTIL, System.currentTimeMillis() + SNOOZE_MS)
                    .apply()
            }
            .setCancelable(true)
            .show()
        dialog?.getButton(AlertDialog.BUTTON_POSITIVE)?.requestFocus()
    }

    private fun download(origin: String, offer: Offer) {
        val pad = (24 * activity.resources.displayMetrics.density).toInt()
        val label = TextView(activity).apply {
            text = activity.getString(R.string.update_downloading, offer.version)
            textSize = 18f
        }
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            isIndeterminate = offer.size <= 0
        }
        val layout = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(pad, pad, pad, pad / 2)
            addView(label)
            addView(bar, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, pad))
        }
        cancelDownload = false
        dialog = AlertDialog.Builder(activity, DIALOG_THEME)
            .setView(layout)
            .setNegativeButton(android.R.string.cancel) { _, _ -> cancelDownload = true }
            .setCancelable(false)
            .show()

        thread(name = "kitsune-update-download", isDaemon = true) {
            val result = runCatching {
                downloadApk(origin, offer.size) { percent ->
                    main.post {
                        bar.isIndeterminate = false
                        bar.progress = percent
                    }
                }
            }
            main.post {
                dialog?.dismiss()
                dialog = null
                if (!isAlive() || cancelDownload) return@post
                result.fold(
                    onSuccess = ::install,
                    onFailure = { toast(activity.getString(R.string.update_failed, it.message ?: "")) },
                )
            }
        }
    }

    private fun downloadApk(origin: String, expectedSize: Long, onProgress: (Int) -> Unit): File {
        val dir = updateDir().apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() } // old updates
        val target = File(dir, "kitsune-tv-update.apk")
        val conn = (URL("$origin/apk").openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 30_000
        }
        try {
            if (conn.responseCode != 200) throw IllegalStateException("HTTP ${conn.responseCode}")
            val total = conn.contentLengthLong.takeIf { it > 0 } ?: expectedSize
            var done = 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        if (cancelDownload) throw InterruptedException("cancelled")
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        done += n
                        val now = SystemClock.uptimeMillis()
                        if (total > 0 && now - lastReport > 150) {
                            lastReport = now
                            onProgress(((done * 100) / total).toInt().coerceIn(0, 100))
                        }
                    }
                }
            }
            if (expectedSize > 0 && done != expectedSize) {
                throw IllegalStateException("incomplete download ($done of $expectedSize bytes)")
            }
        } catch (e: Exception) {
            target.delete()
            throw e
        } finally {
            conn.disconnect()
        }

        // Make sure it really is a newer Kitsune TV before offering to install it.
        val info = activity.packageManager.getPackageArchiveInfo(target.path, 0)
        if (info == null || info.packageName != activity.packageName) {
            target.delete()
            throw IllegalStateException("not a Kitsune TV APK")
        }
        return target
    }

    private fun install(apk: File) {
        if (canInstall()) {
            launchInstaller(apk)
            return
        }
        // Android 8+: the user must allow this app to install apps once.
        pendingInstall = apk
        dialog = AlertDialog.Builder(activity, DIALOG_THEME)
            .setTitle(R.string.update_permission_title)
            .setMessage(R.string.update_permission_message)
            .setPositiveButton(R.string.update_open_settings) { _, _ -> openInstallSettings(apk) }
            .setNegativeButton(android.R.string.cancel) { _, _ -> pendingInstall = null }
            .show()
        dialog?.getButton(AlertDialog.BUTTON_POSITIVE)?.requestFocus()
    }

    private fun openInstallSettings(apk: File) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return launchInstaller(apk)
        try {
            activity.startActivity(
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}"),
                ),
            )
        } catch (e: ActivityNotFoundException) {
            // Some TV builds have no such screen: the system installer then
            // explains how to allow it.
            pendingInstall = null
            launchInstaller(apk)
        }
    }

    private fun launchInstaller(apk: File) {
        val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
        } else {
            Uri.fromFile(apk)
        }
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            activity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            toast(activity.getString(R.string.update_failed, "no installer"))
        }
    }

    private fun canInstall(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            activity.packageManager.canRequestPackageInstalls()

    /**
     * Where the downloaded APK goes. Android 7+ shares it through FileProvider
     * from the private cache; Android 6's installer needs a file it can read.
     */
    private fun updateDir(): File =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            File(activity.cacheDir, "updates")
        } else {
            File(activity.externalCacheDir ?: activity.cacheDir, "updates")
        }

    private fun isAlive() = !activity.isFinishing && !activity.isDestroyed

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    companion object {
        private const val PREFS = "kitsune_tv_updates"
        private const val KEY_LAST_CHECK = "last_check"
        private const val KEY_SNOOZE_UNTIL = "snooze_until"
        private const val CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000L
        private const val SNOOZE_MS = 24 * 60 * 60 * 1000L
        private const val DIALOG_THEME = android.R.style.Theme_Material_Dialog_Alert

        /** "1.2.0" (a "-debug" suffix is ignored). */
        fun currentVersion(): String = BuildConfig.VERSION_NAME.substringBefore('-')

        fun compareVersions(a: String, b: String): Int {
            val pa = a.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
            val pb = b.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
            for (i in 0 until maxOf(pa.size, pb.size)) {
                val d = pa.getOrElse(i) { 0 } - pb.getOrElse(i) { 0 }
                if (d != 0) return d
            }
            return 0
        }
    }
}
