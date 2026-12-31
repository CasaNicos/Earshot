package app.earshot.android

import android.app.NotificationManager
import android.content.pm.ServiceInfo
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.view.KeyEvent
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The Android Auto path, end to end, with no phone screen: the test connects to the media browser
 * service as the car does, reads the room list, picks a room, works the microphone with a media
 * button, uses the custom actions, and leaves through the notification's own Leave button.
 *
 * Needs an app that is already set up (server address, permissions, a profile) and a reachable server.
 */
@RunWith(AndroidJUnit4::class)
class CarFlowTest {
    private fun notification() =
        Support.context.getSystemService(NotificationManager::class.java).activeNotifications.firstOrNull { it.id == VoiceService.NOTIFICATION_ID }?.notification

    @Test
    fun browseJoinControlLeave() {
        val client = Support.connect()

        // 1. the room list
        val items = Support.children(client)
        Support.log("browse tree: " + items.joinToString { "${it.mediaId}=\"${it.description.title}\"" })
        val state = Support.onMain { Engine.state }
        assertTrue("the page reported in", Support.onMain { Engine.stateSeen })
        assertTrue("profile exists", state.ready)
        assertEquals(MediaHub.ID_EVERYONE, items[0].mediaId)
        assertEquals("Everyone Nearby", items[0].description.title.toString())
        assertTrue("server offers channels", state.channels.isNotEmpty())
        for ((i, c) in state.channels.withIndex()) {
            assertEquals(MediaHub.ID_CHANNEL + c.key, items[1 + i].mediaId)
            assertEquals(c.name, items[1 + i].description.title.toString())
        }
        if (state.convoyCode.length >= 3) {
            assertEquals(MediaHub.ID_CONVOY + state.convoyCode, items.last().mediaId)
            assertEquals("Convoy ${state.convoyCode}", items.last().description.title.toString())
        }
        assertTrue(items.all { it.isPlayable })
        assertFalse("nothing is live before a room is chosen", state.live)
        assertFalse(VoiceService.running)

        // 2. choose a channel, as a tap on the car screen would
        val channel = state.channels.first()
        Support.onMain { client.controller.transportControls.playFromMediaId(MediaHub.ID_CHANNEL + channel.key, null) }
        Support.waitFor("room live after join from the browse tree") { Engine.state.live }
        val live = Support.onMain { Engine.state }
        Support.log("joined from browse tree: label=\"${live.label}\" mode=${live.mode} channel=${live.channel} listenOnly=${live.listenOnly}")
        assertEquals("channel", live.mode)
        assertEquals(channel.key, live.channel)

        // 3. foreground service, notification, session
        Support.waitFor("foreground service running") { VoiceService.running }
        Support.waitFor("notification posted") { notification() != null }
        val n = notification()!!
        val types = VoiceService.activeTypes
        Support.log("notification: title=\"${n.extras.getCharSequence("android.title")}\" text=\"${n.extras.getCharSequence("android.text")}\" actions=${n.actions.map { it.title }} fgsTypes=0x${Integer.toHexString(types)}")
        assertEquals(live.label, n.extras.getCharSequence("android.title").toString())
        assertTrue(types and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK != 0)
        Support.waitFor("session active with metadata") {
            MediaHub.session.isActive && client.controller.metadata?.getString(MediaMetadataCompat.METADATA_KEY_TITLE) == Engine.state.label
        }
        val meta = Support.onMain { client.controller.metadata }
        Support.log("now playing: title=\"${meta.getString(MediaMetadataCompat.METADATA_KEY_TITLE)}\" subtitle=\"${meta.getString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE)}\"")
        assertTrue(meta.getString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE).endsWith("in earshot"))
        val custom = Support.onMain { client.controller.playbackState.customActions.map { it.name.toString() } }
        Support.log("custom actions: $custom")
        assertEquals(listOf("Say again", "Who's around", "Leave"), custom)

        if (!live.listenOnly) {
            // 4. play/pause is the microphone
            assertEquals(PlaybackStateCompat.STATE_PLAYING, Support.onMain { client.controller.playbackState.state })
            val before = Support.js("window.__earshot.audio.muted")
            Support.onMain { client.controller.dispatchMediaButtonEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)) }
            Support.waitFor("page muted after media key") { Engine.state.muted }
            Thread.sleep(1200) // let the page's own report replace the optimistic one
            assertEquals("true", Support.js("window.__earshot.audio.muted"))
            assertEquals(PlaybackStateCompat.STATE_PAUSED, Support.onMain { client.controller.playbackState.state })
            Support.log("media key: page audio.muted $before -> true, playback state PAUSED")
            Support.onMain { client.controller.transportControls.play() }
            Support.waitFor("page unmuted after play") { !Engine.state.muted }
            Thread.sleep(1200)
            assertEquals("false", Support.js("window.__earshot.audio.muted"))
            assertEquals(PlaybackStateCompat.STATE_PLAYING, Support.onMain { client.controller.playbackState.state })
            Support.log("play: page audio.muted -> false, playback state PLAYING")
        } else {
            Support.log("microphone not available in this run (listen only): media key part skipped")
        }

        // 5. custom actions reach the page
        Support.onMain { client.controller.transportControls.sendCustomAction(MediaHub.ACTION_WHO_AROUND, null) }
        Support.onMain { client.controller.transportControls.sendCustomAction(MediaHub.ACTION_SAY_AGAIN, null) }
        Thread.sleep(2500)
        val cmdLog = Support.js("JSON.stringify(window.__earshotNative.log)") ?: ""
        Support.log("commands the page received: $cmdLog")
        assertTrue(cmdLog.contains("whoAround") && cmdLog.contains("sayAgain"))
        val spoken = Support.js("JSON.stringify(window.__earshot.speaker.log.slice(-2))")
        Support.log("page's speaker log: $spoken ; handed to the phone's voice: ${synchronized(Engine.speech.spoken) { Engine.speech.spoken.takeLast(2) }}")

        // 6. switch rooms from the car: Everyone Nearby
        Support.onMain { client.controller.transportControls.playFromMediaId(MediaHub.ID_EVERYONE, null) }
        Support.waitFor("switched to Everyone Nearby") { Engine.state.live && Engine.state.mode == "everyone" }
        Support.log("switched room from browse tree: label=\"${Support.onMain { Engine.state.label }}\"")
        Support.waitFor("service still running after the switch") { VoiceService.running }

        // 7. Leave, by firing the notification's own Leave button
        Support.waitFor("notification shows the new room") { notification()?.extras?.getCharSequence("android.title")?.toString() == Engine.state.label }
        val leave = notification()!!.actions.first { it.title.toString() == "Leave" }
        leave.actionIntent.send()
        Support.waitFor("room left") { !Engine.state.live }
        Support.waitFor("foreground service stopped") { !VoiceService.running }
        Support.waitFor("notification removed") { notification() == null }
        assertFalse(Support.onMain { MediaHub.session.isActive })
        assertNotNull(Support.js("1"))
        Support.log("left through the notification: live=false, service stopped, notification gone, session inactive")
        Support.onMain { client.browser.disconnect() }
    }
}
