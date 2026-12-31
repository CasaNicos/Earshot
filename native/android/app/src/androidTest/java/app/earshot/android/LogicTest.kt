package app.earshot.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** The small pure pieces: address tidying, state parsing, browse ids. Needs no server. */
@RunWith(AndroidJUnit4::class)
class LogicTest {
    @Test
    fun serverAddressIsTidied() {
        assertEquals("https://host.example:8443", Prefs.normalizeServer("  host.example:8443/some/path "))
        assertEquals("https://host.example", Prefs.normalizeServer("HTTPS://Host.Example/"))
        assertEquals("http://localhost:8600", Prefs.normalizeServer("http://localhost:8600"))
        assertEquals("", Prefs.normalizeServer("http://host.example:8600")) // no microphone on plain http
        assertEquals("", Prefs.normalizeServer("javascript:alert(1)"))
        assertEquals("", Prefs.normalizeServer(""))
    }

    @Test
    fun originsCompare() {
        assertEquals("https://a.example", Prefs.originOf("https://a.example:443/x?y#z"))
        assertEquals("https://a.example:8443", Prefs.originOf("https://A.example:8443/"))
        assertEquals("", Prefs.originOf("about:blank"))
    }

    @Test
    fun stateIsParsed() {
        val s = RoomState.parse(
            """{"live":true,"label":"Convoy ROAD7X","mode":"convoy","count":6,"micMode":"ptt","muted":true,"talking":false,
               "listenOnly":false,"channels":[{"key":"cb19","name":"Channel 19"},{"key":"","name":"bad"}],"channel":"cb19",
               "convoyCode":"ROAD7X","ready":true,"somethingNew":1}""",
        )
        assertNotNull(s)
        s!!
        assertTrue(s.live && s.ready && s.muted && s.pushToTalk)
        assertEquals("Convoy ROAD7X", s.label)
        assertEquals(6, s.count)
        assertEquals(listOf(Channel("cb19", "Channel 19")), s.channels)
        assertEquals("ROAD7X", s.convoyCode)
        assertNull(RoomState.parse("not json"))
        assertNull(RoomState.parse(""))
        val cached = RoomState.parse(s.toCacheJson())!!
        assertFalse(cached.live)
        assertEquals(s.channels, cached.channels)
        assertEquals(s.convoyCode, cached.convoyCode)
    }

    @Test
    fun browseIdsBecomeJoinCommands() {
        assertEquals("""{"mode":"everyone"}""", MediaHub.joinArgFor("room/everyone").toString())
        assertEquals("""{"mode":"channel","channel":"cb19"}""", MediaHub.joinArgFor("room/channel/cb19").toString())
        assertEquals("""{"mode":"convoy","code":"ROAD7X"}""", MediaHub.joinArgFor("room/convoy/ROAD7X").toString())
        assertNull(MediaHub.joinArgFor("setup"))
        assertNull(MediaHub.joinArgFor("room/channel/"))
        assertNull(MediaHub.joinArgFor(null))
    }
}
