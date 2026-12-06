package moe.kitsune.tv

import org.json.JSONObject

/**
 * In-process channel from [PlayerActivity] back to the WebView in
 * [MainActivity]. Events are queued while no listener is attached (e.g. the
 * main activity was recreated) and delivered once it is.
 */
object PlaybackEvents {
    private val pending = ArrayDeque<JSONObject>()
    private var listener: ((JSONObject) -> Unit)? = null

    @Synchronized
    fun emit(event: JSONObject) {
        val l = listener
        if (l != null) {
            l(event)
        } else {
            // Only the latest progress matters; keep "closed" events.
            if (event.optString("type") == "progress") {
                pending.removeAll { it.optString("type") == "progress" }
            }
            pending.addLast(event)
            while (pending.size > 20) pending.removeFirst()
        }
    }

    @Synchronized
    fun attach(l: (JSONObject) -> Unit) {
        listener = l
        while (pending.isNotEmpty()) l(pending.removeFirst())
    }

    @Synchronized
    fun detach(l: (JSONObject) -> Unit) {
        if (listener === l) listener = null
    }
}
