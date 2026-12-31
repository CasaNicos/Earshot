package app.earshot.android

import android.content.Context
import android.net.Uri

/** The few things the shell itself remembers. Profiles and settings live in the web client's own storage. */
class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("earshot", Context.MODE_PRIVATE)

    /** The server address, e.g. https://host:8443. Empty until the first-run screen has been answered. */
    var server: String
        get() = sp.getString("server", "") ?: ""
        set(v) = sp.edit().putString("server", v).apply()

    /** Last state seen from the page (without the live parts). */
    var cachedState: String
        get() = sp.getString("state", "") ?: ""
        set(v) = sp.edit().putString("state", v).apply()

    /** Last room joined, as the JSON argument of the `join` command. */
    var lastJoin: String
        get() = sp.getString("lastJoin", "") ?: ""
        set(v) = sp.edit().putString("lastJoin", v).apply()

    var permissionsExplained: Boolean
        get() = sp.getBoolean("permsExplained", false)
        set(v) = sp.edit().putBoolean("permsExplained", v).apply()

    companion object {
        /**
         * Tidy what was typed into an address: add https:// when missing, drop any path.
         * Returns "" when it cannot be a usable server (plain http is only accepted for this device itself,
         * because phones give the microphone to secure pages only).
         */
        fun normalizeServer(input: String): String {
            var s = input.trim()
            if (s.isEmpty()) return ""
            if (!s.contains("://")) s = "https://$s"
            val u = try {
                Uri.parse(s)
            } catch (e: Exception) {
                return ""
            }
            val scheme = (u.scheme ?: "").lowercase()
            val host = (u.host ?: "").lowercase()
            // a plain host name or address and nothing else (no user info, no odd characters)
            if (!Regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$").matches(host) || u.userInfo != null) return ""
            val local = host == "localhost" || host == "127.0.0.1"
            if (scheme != "https" && !(scheme == "http" && local)) return ""
            val port = if (u.port > 0) ":${u.port}" else ""
            return "$scheme://$host$port"
        }

        /** scheme://host:port with default ports left out, for comparing where a link goes. */
        fun originOf(url: String?): String {
            if (url.isNullOrEmpty()) return ""
            val u = try {
                Uri.parse(url)
            } catch (e: Exception) {
                return ""
            }
            val scheme = (u.scheme ?: "").lowercase()
            val host = (u.host ?: "").lowercase()
            if (scheme.isEmpty() || host.isEmpty()) return ""
            val def = if (scheme == "https") 443 else if (scheme == "http") 80 else -1
            val port = if (u.port > 0 && u.port != def) ":${u.port}" else ""
            return "$scheme://$host$port"
        }
    }
}
