package app.earshot.android

import org.json.JSONArray
import org.json.JSONObject

/** One CB-style channel the server offers. */
data class Channel(val key: String, val name: String)

/**
 * What the web client last told us through `EarshotNative.state(json)`.
 * `live` false means the home screen; `ready` false means no profile yet.
 */
data class RoomState(
    val ready: Boolean = false,
    val live: Boolean = false,
    val label: String = "",
    val mode: String = "",
    val count: Int = 0,
    val micMode: String = "open",
    val muted: Boolean = false,
    val talking: Boolean = false,
    val listenOnly: Boolean = false,
    val sos: Boolean = false,
    val channels: List<Channel> = emptyList(),
    val channel: String = "",
    val convoyCode: String = "",
) {
    val pushToTalk: Boolean get() = micMode == "ptt"

    /** The parts worth remembering between app starts, so Android Auto has something to show at once. */
    fun toCacheJson(): String = JSONObject().apply {
        put("ready", ready)
        put("micMode", micMode)
        put("channel", channel)
        put("convoyCode", convoyCode)
        put("channels", JSONArray().also { arr -> channels.forEach { arr.put(JSONObject().put("key", it.key).put("name", it.name)) } })
    }.toString()

    companion object {
        fun parse(json: String?): RoomState? {
            if (json.isNullOrBlank()) return null
            return try {
                val o = JSONObject(json)
                val list = ArrayList<Channel>()
                val arr = o.optJSONArray("channels")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val c = arr.optJSONObject(i) ?: continue
                        val key = c.optString("key")
                        if (key.isNotEmpty()) list.add(Channel(key, c.optString("name", key)))
                    }
                }
                RoomState(
                    ready = o.optBoolean("ready", false),
                    live = o.optBoolean("live", false),
                    label = o.optString("label", ""),
                    mode = o.optString("mode", ""),
                    count = o.optInt("count", 0),
                    micMode = if (o.optString("micMode") == "ptt") "ptt" else "open",
                    muted = o.optBoolean("muted", false),
                    talking = o.optBoolean("talking", false),
                    listenOnly = o.optBoolean("listenOnly", false),
                    sos = o.optBoolean("sos", false),
                    channels = list,
                    channel = o.optString("channel", ""),
                    convoyCode = o.optString("convoyCode", ""),
                )
            } catch (e: Exception) {
                null
            }
        }
    }
}
