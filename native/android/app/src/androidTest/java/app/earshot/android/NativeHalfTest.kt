package app.earshot.android

import android.app.NotificationManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.view.KeyEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The native half on its own, with the web page played by the test: states are fed in exactly as
 * `EarshotNative.state(json)` would deliver them, and the test checks what Android then shows
 * (foreground service, notification, media session) and how media buttons are handled.
 *
 * Run on an app with no server address set (after "pm clear") and the microphone, location and
 * notification permissions granted with "pm grant". No server and no WebView are involved, so
 * this says nothing about the page itself.
 */
@RunWith(AndroidJUnit4::class)
class NativeHalfTest {
    private fun notification() =
        Support.context.getSystemService(NotificationManager::class.java).activeNotifications.firstOrNull { it.id == VoiceService.NOTIFICATION_ID }?.notification

    private fun state(live: Boolean, muted: Boolean = false, count: Int = 6) =
        """{"ready":true,"live":$live,"label":"Channel 19","mode":"channel","count":$count,"micMode":"open","muted":$muted,"talking":false,
           "listenOnly":false,"channels":[{"key":"cb19","name":"Channel 19"}],"channel":"cb19","convoyCode":"ROAD7X"}"""

    @Test
    fun roomLifecycle() {
        assertFalse(VoiceService.running)
        Support.onMain { Engine.injectStateForTest(state(live = true)) }

        Support.waitFor("foreground service running") { VoiceService.running }
        Support.waitFor("notification posted") { notification() != null }
        var n = notification()!!
        Support.log("fgs types accepted: 0x${Integer.toHexString(VoiceService.activeTypes)}")
        Support.log("notification: title=\"${n.extras.getCharSequence("android.title")}\" text=\"${n.extras.getCharSequence("android.text")}\" actions=${n.actions.map { it.title }}")
        assertEquals("Channel 19", n.extras.getCharSequence("android.title").toString())
        assertEquals("6 in earshot · Mic live", n.extras.getCharSequence("android.text").toString())
        assertEquals(listOf("Mute", "Leave"), n.actions.map { it.title.toString() })

        val client = Support.connect()
        Support.waitFor("session active") { MediaHub.session.isActive && client.controller.metadata != null }
        val meta = Support.onMain { client.controller.metadata }
        Support.log("session: title=\"${meta.getString(MediaMetadataCompat.METADATA_KEY_TITLE)}\" subtitle=\"${meta.getString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE)}\" state=${Support.onMain { client.controller.playbackState.state }} custom=${Support.onMain { client.controller.playbackState.customActions.map { it.name } }}")
        assertEquals("Channel 19", meta.getString(MediaMetadataCompat.METADATA_KEY_TITLE))
        assertEquals("6 in earshot", meta.getString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE))
        assertEquals(PlaybackStateCompat.STATE_PLAYING, Support.onMain { client.controller.playbackState.state })
        assertEquals(listOf("Say again", "Who's around", "Leave"), Support.onMain { client.controller.playbackState.customActions.map { it.name.toString() } })

        // a media button: the shell flips to muted at once (the page would confirm a moment later)
        Support.onMain { client.controller.dispatchMediaButtonEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)) }
        Support.waitFor("muted after play/pause key") { Engine.state.muted }
        Support.waitFor("session paused") { client.controller.playbackState.state == PlaybackStateCompat.STATE_PAUSED }
        Support.waitFor("notification offers Unmute") { notification()?.actions?.firstOrNull()?.title?.toString() == "Unmute" }
        n = notification()!!
        Support.log("after play/pause key: muted=true, session PAUSED, notification text=\"${n.extras.getCharSequence("android.text")}\" actions=${n.actions.map { it.title }}")
        assertEquals("6 in earshot · Muted", n.extras.getCharSequence("android.text").toString())

        Support.onMain { client.controller.dispatchMediaButtonEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_HEADSETHOOK)) }
        Support.waitFor("unmuted after headset hook") { !Engine.state.muted }
        Support.waitFor("session playing") { client.controller.playbackState.state == PlaybackStateCompat.STATE_PLAYING }
        Support.log("after headset hook: muted=false, session PLAYING")

        // the count changes: the notification follows
        Support.onMain { Engine.injectStateForTest(state(live = true, count = 1)) }
        Support.waitFor("notification follows the count") { notification()?.extras?.getCharSequence("android.text")?.toString() == "1 in earshot · Mic live" }

        // the page reports the room is over: everything is taken down
        Support.onMain { Engine.injectStateForTest(state(live = false)) }
        Support.waitFor("foreground service stopped") { !VoiceService.running }
        Support.waitFor("notification removed") { notification() == null }
        assertFalse(Support.onMain { MediaHub.session.isActive })
        Support.log("after live=false: service stopped, notification gone, session inactive")
        assertTrue(true)
        Support.onMain { client.browser.disconnect() }
    }
}
