package app.earshot.android

import android.app.Application
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Bundle
import android.support.v4.media.MediaBrowserCompat.MediaItem
import android.support.v4.media.MediaDescriptionCompat
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.view.KeyEvent
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * The media session: what makes the lock screen, a headset button, a steering-wheel button and
 * Android Auto able to work the microphone. "Playing" means the mic is live (or, in push-to-talk,
 * that you are talking); "paused" means muted. There is no track and no seeking.
 */
object MediaHub {
    const val ROOT = "earshot-root"
    const val EMPTY_ROOT = "earshot-empty"
    const val ID_EVERYONE = "room/everyone"
    const val ID_CHANNEL = "room/channel/"
    const val ID_CONVOY = "room/convoy/"
    const val ID_SETUP = "setup"

    const val ACTION_SAY_AGAIN = "app.earshot.android.SAY_AGAIN"
    const val ACTION_WHO_AROUND = "app.earshot.android.WHO_AROUND"
    const val ACTION_LEAVE = "app.earshot.android.LEAVE"

    private lateinit var app: Application
    lateinit var session: MediaSessionCompat
        private set
    private var lastMeta = ""
    private var art: Bitmap? = null

    fun init(application: Application) {
        app = application
        session = MediaSessionCompat(application, "Earshot")
        session.setCallback(Callback())
        session.setSessionActivity(
            PendingIntent.getActivity(
                application, 1,
                Intent(application, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ),
        )
        Engine.addListener { refresh() }
        refresh()
    }

    /** Why a room cannot be started from the car right now, or null when all is well. */
    fun problem(context: Context = app): String? = when {
        !Engine.configured || !Engine.permissionsOk -> context.getString(R.string.setup_needed)
        Engine.loadProblem != null -> context.getString(R.string.server_unreachable)
        !Engine.state.ready -> context.getString(R.string.setup_needed) // no profile yet (or never seen one)
        else -> null
    }

    fun subtitle(s: RoomState): String = app.resources.getQuantityString(R.plurals.in_earshot, s.count, s.count)

    fun status(s: RoomState): String = app.getString(
        when {
            s.listenOnly -> R.string.status_listen_only
            s.pushToTalk -> if (s.muted) R.string.status_ptt_idle else R.string.status_ptt_talking
            s.muted -> R.string.status_muted
            else -> R.string.status_live
        },
    )

    /** Bring the session in line with the engine. Cheap; called on every state change. */
    fun refresh() {
        val s = Engine.state
        val b = PlaybackStateCompat.Builder()
        val always = PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID or PlaybackStateCompat.ACTION_PLAY_FROM_SEARCH
        val problem = problem()
        when {
            s.live -> {
                var actions = always or PlaybackStateCompat.ACTION_STOP
                if (!s.listenOnly) {
                    actions = actions or PlaybackStateCompat.ACTION_PLAY_PAUSE or PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE
                }
                b.setActions(actions)
                val playing = s.listenOnly || !s.muted
                b.setState(
                    if (playing) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED,
                    PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN,
                    if (playing) 1f else 0f,
                )
                b.addCustomAction(PlaybackStateCompat.CustomAction.Builder(ACTION_SAY_AGAIN, app.getString(R.string.action_say_again), R.drawable.ic_replay).build())
                b.addCustomAction(PlaybackStateCompat.CustomAction.Builder(ACTION_WHO_AROUND, app.getString(R.string.action_who_around), R.drawable.ic_people).build())
                b.addCustomAction(PlaybackStateCompat.CustomAction.Builder(ACTION_LEAVE, app.getString(R.string.action_leave), R.drawable.ic_leave).build())
            }
            problem != null -> {
                b.setActions(always)
                b.setState(PlaybackStateCompat.STATE_ERROR, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 0f)
                b.setErrorMessage(PlaybackStateCompat.ERROR_CODE_AUTHENTICATION_EXPIRED, problem)
            }
            Engine.joining -> {
                b.setActions(always or PlaybackStateCompat.ACTION_STOP)
                b.setState(PlaybackStateCompat.STATE_CONNECTING, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 0f)
            }
            else -> {
                b.setActions(always or PlaybackStateCompat.ACTION_PLAY)
                b.setState(PlaybackStateCompat.STATE_NONE, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 0f)
            }
        }
        session.setPlaybackState(b.build())

        val title = if (s.live) s.label else ""
        val sub = if (s.live) subtitle(s) else ""
        val key = "$title|$sub"
        if (key != lastMeta) {
            lastMeta = key
            if (s.live) {
                session.setMetadata(
                    MediaMetadataCompat.Builder()
                        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
                        .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title)
                        .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, sub)
                        .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, sub)
                        .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, app.getString(R.string.app_name))
                        .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, -1L)
                        .putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, artwork())
                        .build(),
                )
            } else {
                session.setMetadata(null)
            }
        }
        if (session.isActive != s.live) session.isActive = s.live
    }

    private fun artwork(): Bitmap {
        art?.let { return it }
        val size = 320
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(ContextCompat.getColor(app, R.color.sign))
        ContextCompat.getDrawable(app, R.drawable.ic_launcher_foreground)?.apply {
            val pad = -(size * 0.25f).toInt() // the adaptive foreground carries its own wide margin
            setBounds(pad, pad, size - pad, size - pad)
            draw(c)
        }
        art = bmp
        return bmp
    }

    /* ------------------------------------------------------------ browse tree */

    /** The rooms that can be joined, for Android Auto's list. One error row when setup is unfinished. */
    fun browseItems(context: Context = app): MutableList<MediaItem> {
        val out = ArrayList<MediaItem>()
        val problem = problem(context)
        if (problem != null) {
            out.add(item(ID_SETUP, problem, null, R.drawable.ic_warning))
            return out
        }
        val s = Engine.state
        out.add(item(ID_EVERYONE, context.getString(R.string.room_everyone), context.getString(R.string.room_everyone_sub), R.drawable.ic_people))
        for (c in s.channels) {
            out.add(item(ID_CHANNEL + c.key, c.name, context.getString(R.string.room_channel_sub), R.drawable.ic_radio))
        }
        if (s.convoyCode.length >= 3) {
            out.add(item(ID_CONVOY + s.convoyCode, context.getString(R.string.room_convoy, s.convoyCode), context.getString(R.string.room_convoy_sub), R.drawable.ic_stat_earshot))
        }
        return out
    }

    private fun item(id: String, title: String, subtitle: String?, icon: Int): MediaItem {
        val d = MediaDescriptionCompat.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setSubtitle(subtitle)
            .setIconBitmap(glyph(icon))
            .build()
        return MediaItem(d, MediaItem.FLAG_PLAYABLE)
    }

    private val glyphs = HashMap<Int, Bitmap>()

    private fun glyph(res: Int): Bitmap = glyphs.getOrPut(res) {
        val size = 96
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        ContextCompat.getDrawable(app, res)?.apply {
            setBounds(0, 0, size, size)
            draw(Canvas(bmp))
        }
        bmp
    }

    /** Turn a browse id into the `join` argument of the web contract. Null for anything else. */
    fun joinArgFor(mediaId: String?): JSONObject? = when {
        mediaId == null -> null
        mediaId == ID_EVERYONE -> JSONObject().put("mode", "everyone")
        mediaId.startsWith(ID_CHANNEL) && mediaId.length > ID_CHANNEL.length ->
            JSONObject().put("mode", "channel").put("channel", mediaId.substring(ID_CHANNEL.length))
        mediaId.startsWith(ID_CONVOY) && mediaId.length > ID_CONVOY.length ->
            JSONObject().put("mode", "convoy").put("code", mediaId.substring(ID_CONVOY.length))
        else -> null
    }

    private fun startRoom(arg: JSONObject?) {
        Engine.ensureStarted()
        if (problem() != null || arg == null) {
            refresh() // shows the reason on the car screen
            return
        }
        Engine.join(arg)
    }

    private class Callback : MediaSessionCompat.Callback() {
        /** Physical buttons: headset, Bluetooth, steering wheel. */
        override fun onMediaButtonEvent(mediaButtonEvent: Intent): Boolean {
            val ev: KeyEvent = if (Build.VERSION.SDK_INT >= 33) {
                mediaButtonEvent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
            } else {
                @Suppress("DEPRECATION")
                mediaButtonEvent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
            } ?: return false
            if (ev.action != KeyEvent.ACTION_DOWN || ev.repeatCount > 0) return true
            when (ev.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> Engine.toggleMic()
                KeyEvent.KEYCODE_MEDIA_PLAY -> Engine.setMuted(false)
                KeyEvent.KEYCODE_MEDIA_PAUSE -> Engine.setMuted(true)
                KeyEvent.KEYCODE_MEDIA_STOP -> Engine.leave()
            }
            return true // a button never starts a room by itself, and never reaches another handler
        }

        /** On-screen play and pause: the lock screen, the car screen, the Assistant. */
        override fun onPlay() {
            if (Engine.state.live) Engine.setMuted(false) else startRoom(lastOrEveryone())
        }

        override fun onPause() = Engine.setMuted(true)

        override fun onStop() = Engine.leave()

        override fun onPlayFromMediaId(mediaId: String?, extras: Bundle?) = startRoom(joinArgFor(mediaId))

        override fun onPlayFromSearch(query: String?, extras: Bundle?) {
            val q = (query ?: "").trim().lowercase()
            val s = Engine.state
            val channel = s.channels.firstOrNull { q.isNotEmpty() && (q.contains(it.name.lowercase()) || q == it.key.lowercase()) }
            val arg = when {
                channel != null -> JSONObject().put("mode", "channel").put("channel", channel.key)
                q.contains("convoy") && s.convoyCode.length >= 3 -> JSONObject().put("mode", "convoy").put("code", s.convoyCode)
                q.contains("everyone") || q.contains("nearby") -> JSONObject().put("mode", "everyone")
                else -> lastOrEveryone()
            }
            startRoom(arg)
        }

        override fun onCustomAction(action: String?, extras: Bundle?) {
            when (action) {
                ACTION_SAY_AGAIN -> Engine.cmd("sayAgain")
                ACTION_WHO_AROUND -> Engine.cmd("whoAround")
                ACTION_LEAVE -> Engine.leave()
            }
        }

        private fun lastOrEveryone(): JSONObject = try {
            val last = Engine.prefs.lastJoin
            if (last.isNotEmpty()) JSONObject(last) else JSONObject().put("mode", "everyone")
        } catch (e: Exception) {
            JSONObject().put("mode", "everyone")
        }
    }
}
