package moe.kitsune.tv

import android.content.Context
import android.net.Uri

/** Persistent app settings (just the server URL for now). */
object Prefs {
    private const val FILE = "kitsune_tv"
    private const val KEY_SERVER = "server_url"

    fun serverUrl(context: Context): String? {
        val saved = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
            .getString(KEY_SERVER, null)
            ?.takeIf { it.isNotBlank() }
        return saved ?: BuildConfig.DEFAULT_SERVER_URL.takeIf { it.isNotBlank() }
    }

    fun setServerUrl(context: Context, url: String) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SERVER, normalize(url))
            .apply()
    }

    /** Trims whitespace and trailing slashes; returns null when not a usable URL. */
    fun normalizeOrNull(raw: String): String? {
        val url = normalize(raw)
        val uri = Uri.parse(url)
        val schemeOk = uri.scheme == "http" || uri.scheme == "https"
        return if (schemeOk && !uri.host.isNullOrBlank()) url else null
    }

    private fun normalize(raw: String) = raw.trim().trimEnd('/')

    /** scheme://host[:port] of a URL, used to check that streams come from our server. */
    fun originOf(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val uri = Uri.parse(url)
        val scheme = uri.scheme ?: return null
        val host = uri.host ?: return null
        val port = if (uri.port != -1) ":${uri.port}" else ""
        return "$scheme://$host$port".lowercase()
    }
}
