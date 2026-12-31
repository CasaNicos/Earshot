package app.earshot.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.support.v4.media.MediaBrowserCompat.MediaItem
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.MediaBrowserServiceCompat

/**
 * Two jobs in one service.
 *
 * 1. Foreground service while a room is live: it is what lets the microphone, location and sound
 *    keep working with the screen off, and it carries the notification with Mute and Leave.
 * 2. Media browser: Android Auto (and anything else that browses media apps) binds here to list
 *    the rooms and to reach the media session.
 */
class VoiceService : MediaBrowserServiceCompat() {
    private val main = Handler(Looper.getMainLooper())
    private var foreground = false
    private var wakeLock: PowerManager.WakeLock? = null
    private var lastShown = ""
    private var lastTree = ""
    private val waiting = ArrayList<Result<MutableList<MediaItem>>>()

    private val listener: (RoomState) -> Unit = { s -> onState(s) }

    override fun onCreate() {
        super.onCreate()
        sessionToken = MediaHub.session.sessionToken
        createChannel()
        lastTree = treeKey()
        Engine.addListener(listener)
    }

    override fun onDestroy() {
        Engine.removeListener(listener)
        releaseWake()
        foreground = false
        running = false
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_START) {
            // startForegroundService() obliges us to go foreground even if the room is already gone
            goForeground()
            if (!Engine.state.live) stopRoom()
        }
        return START_NOT_STICKY
    }

    private fun onState(s: RoomState) {
        if (foreground) {
            if (s.live) showNotification(false) else stopRoom()
        }
        val tree = treeKey()
        if (tree != lastTree) {
            lastTree = tree
            notifyChildrenChanged(MediaHub.ROOT)
        }
        if (waiting.isNotEmpty() && Engine.stateSeen) answerWaiting()
    }

    /* --------------------------------------------------------- foreground + wake lock */

    private fun goForeground() {
        val n = buildNotification()
        var types = 0
        if (Build.VERSION.SDK_INT >= 29) {
            types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            if (Engine.has(Manifest.permission.ACCESS_FINE_LOCATION) || Engine.has(Manifest.permission.ACCESS_COARSE_LOCATION)) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            }
            if (Build.VERSION.SDK_INT >= 30 && Engine.has(Manifest.permission.RECORD_AUDIO)) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, n, types)
            activeTypes = types
        } catch (e: Exception) {
            // Android refuses microphone and location types when the room was started while the app
            // was not on screen (e.g. from the car before the phone app was ever opened). Sound still works.
            Log.w(TAG, "full foreground start refused, falling back to playback only", e)
            try {
                val fallback = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
                ServiceCompat.startForeground(this, NOTIFICATION_ID, n, fallback)
                activeTypes = fallback
            } catch (e2: Exception) {
                Log.e(TAG, "foreground start refused", e2)
                activeTypes = 0
                return
            }
        }
        foreground = true
        running = true
        lastShown = shownKey()
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "earshot:voice").apply {
                setReferenceCounted(false)
                acquire(12 * 60 * 60 * 1000L) // released when the room ends; the cap is a safety net
            }
        }
    }

    private fun stopRoom() {
        releaseWake()
        if (foreground) ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        foreground = false
        running = false
        activeTypes = 0
        lastShown = ""
        stopSelf() // a bound Android Auto keeps the browser side alive; the room part is over
    }

    private fun releaseWake() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    /* ------------------------------------------------------------------ notification */

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = getSystemService(NotificationManager::class.java)
        val ch = NotificationChannel(CHANNEL_ID, getString(R.string.channel_voice), NotificationManager.IMPORTANCE_LOW)
        ch.description = getString(R.string.channel_voice_desc)
        ch.setShowBadge(false)
        ch.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        nm.createNotificationChannel(ch)
    }

    private fun shownKey(): String {
        val s = Engine.state
        return "${s.label}|${s.count}|${s.muted}|${s.micMode}|${s.listenOnly}"
    }

    private fun showNotification(force: Boolean) {
        val key = shownKey()
        if (!force && key == lastShown) return
        lastShown = key
        try {
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification())
        } catch (e: SecurityException) {
            Log.w(TAG, "notification not allowed", e)
        }
    }

    private fun action(icon: Int, title: Int, what: String, code: Int): NotificationCompat.Action {
        val pi = PendingIntent.getBroadcast(
            this, code,
            Intent(this, ActionReceiver::class.java).setAction(what),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Action.Builder(icon, getString(title), pi).build()
    }

    private fun buildNotification(): Notification {
        val s = Engine.state
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val b = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_earshot)
            .setColor(ContextCompat.getColor(this, R.color.sign))
            .setContentTitle(if (s.label.isNotEmpty()) s.label else getString(R.string.app_name))
            .setContentText("${MediaHub.subtitle(s)} · ${MediaHub.status(s)}")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)

        var shown = 0
        if (!s.listenOnly) {
            b.addAction(
                when {
                    s.pushToTalk && s.muted -> action(R.drawable.ic_mic, R.string.action_talk, ActionReceiver.UNMUTE, 11)
                    s.pushToTalk -> action(R.drawable.ic_mic_off, R.string.action_stop_talking, ActionReceiver.MUTE, 12)
                    s.muted -> action(R.drawable.ic_mic, R.string.action_unmute, ActionReceiver.UNMUTE, 11)
                    else -> action(R.drawable.ic_mic_off, R.string.action_mute, ActionReceiver.MUTE, 12)
                },
            )
            shown++
        }
        b.addAction(action(R.drawable.ic_leave, R.string.action_leave, ActionReceiver.LEAVE, 13))
        shown++

        // Media style ties the notification to the session, which is what puts the controls on the lock screen.
        b.setStyle(
            androidx.media.app.NotificationCompat.MediaStyle()
                .setMediaSession(MediaHub.session.sessionToken)
                .setShowActionsInCompactView(*IntArray(shown) { it }),
        )
        return b.build()
    }

    /* ---------------------------------------------------------------- media browser */

    override fun onGetRoot(clientPackageName: String, clientUid: Int, rootHints: Bundle?): BrowserRoot? {
        // The list holds the convoy code, so it is only shown to this app, the system and the car.
        val trusted = clientUid == Process.myUid() || clientUid == Process.SYSTEM_UID || clientPackageName in CAR_CLIENTS
        return BrowserRoot(if (trusted) MediaHub.ROOT else MediaHub.EMPTY_ROOT, null)
    }

    override fun onLoadChildren(parentId: String, result: Result<MutableList<MediaItem>>) {
        if (parentId != MediaHub.ROOT) {
            result.sendResult(ArrayList())
            return
        }
        // Asking for the list is how the car wakes the app: start the page so there is something to join.
        val started = Engine.ensureStarted()
        if (!started || Engine.stateSeen || Engine.loadProblem != null) {
            result.sendResult(MediaHub.browseItems(this))
            return
        }
        // The page has not reported in yet: hold the answer for a moment rather than show a stale list.
        result.detach()
        waiting.add(result)
        main.removeCallbacks(giveUpWaiting)
        main.postDelayed(giveUpWaiting, 6_000)
    }

    private val giveUpWaiting = Runnable { answerWaiting() }

    private fun answerWaiting() {
        main.removeCallbacks(giveUpWaiting)
        val list = ArrayList(waiting)
        waiting.clear()
        for (r in list) {
            try {
                r.sendResult(MediaHub.browseItems(this))
            } catch (e: IllegalStateException) {
                // already answered
            }
        }
        lastTree = treeKey()
    }

    private fun treeKey(): String {
        val s = Engine.state
        return "${MediaHub.problem(this)}|${s.channels.joinToString(",") { it.key + "=" + it.name }}|${s.convoyCode}"
    }

    companion object {
        private const val TAG = "Earshot"
        const val CHANNEL_ID = "voice"
        const val NOTIFICATION_ID = 1
        const val ACTION_START = "app.earshot.android.START_ROOM"

        /** Android Auto, Android Automotive's media centre, the Assistant, Wear OS and the system media controls. */
        val CAR_CLIENTS = setOf(
            "com.google.android.projection.gearhead",
            "com.google.android.autosimulator",
            "com.android.car.media",
            "com.android.car.carlauncher",
            "com.google.android.carassistant",
            "com.google.android.googlequicksearchbox",
            "com.google.android.wearable.app",
            "com.android.systemui",
        )

        /** True while the service is in the foreground for a room. */
        @Volatile
        var running = false
            private set

        /** The foreground service types Android actually accepted (for diagnostics and tests). */
        @Volatile
        var activeTypes = 0
            private set

        private var lastStartAt = 0L

        fun start(context: Context) {
            val now = android.os.SystemClock.elapsedRealtime()
            if (running || now - lastStartAt < 3_000) return
            lastStartAt = now
            try {
                ContextCompat.startForegroundService(context, Intent(context, VoiceService::class.java).setAction(ACTION_START))
            } catch (e: Exception) {
                // Android does not let a hidden app start a foreground service in every situation.
                // The room still runs for as long as the car (or anything else) stays bound to us.
                Log.w(TAG, "could not start the foreground service", e)
            }
        }
    }
}
