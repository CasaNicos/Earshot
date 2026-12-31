package app.earshot.android

import android.support.v4.media.session.PlaybackStateCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Run on a freshly installed (or "pm clear"-ed) app: no server address, no permissions, no profile.
 * The car must get one clear row telling the driver to finish setting up on the phone, and
 * choosing a room must not start anything.
 */
@RunWith(AndroidJUnit4::class)
class SetupNeededTest {
    @Test
    fun carShowsSetupMessage() {
        val needed = Support.context.getString(R.string.setup_needed)
        val client = Support.connect()
        val items = Support.children(client)
        Support.log("browse tree before setup: " + items.joinToString { "${it.mediaId}=\"${it.description.title}\"" })
        assertEquals(1, items.size)
        assertEquals(needed, items[0].description.title.toString())

        Support.onMain { client.controller.transportControls.playFromMediaId(MediaHub.ID_EVERYONE, null) }
        Thread.sleep(1500)
        val pb = Support.onMain { client.controller.playbackState }
        Support.log("playback state before setup: state=${pb.state} error=\"${pb.errorMessage}\"")
        assertEquals(PlaybackStateCompat.STATE_ERROR, pb.state)
        assertEquals(needed, pb.errorMessage.toString())
        assertFalse(Support.onMain { Engine.state.live })
        assertFalse(VoiceService.running)
        Support.onMain { client.browser.disconnect() }
    }
}
