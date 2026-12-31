package app.earshot.android

import android.content.ComponentName
import android.content.Context
import android.os.SystemClock
import android.support.v4.media.MediaBrowserCompat
import android.support.v4.media.session.MediaControllerCompat
import android.util.Log
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Helpers shared by the on-device tests. The tests play the part of Android Auto: a media browser with no phone screen. */
object Support {
    const val TAG = "EarshotTest"
    val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    fun log(msg: String) {
        Log.i(TAG, msg)
        println(msg)
    }

    fun <T> onMain(block: () -> T): T {
        val out = AtomicReference<T>()
        InstrumentationRegistry.getInstrumentation().runOnMainSync { out.set(block()) }
        return out.get()
    }

    /** Poll on the main thread until [cond] holds. */
    fun waitFor(what: String, timeoutMs: Long = 90_000, cond: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + timeoutMs
        while (SystemClock.elapsedRealtime() < end) {
            if (onMain(cond)) return
            Thread.sleep(250)
        }
        throw AssertionError("timed out waiting for: $what (state=${onMain { Engine.state }})")
    }

    /** Evaluate JavaScript in the page and return the JSON text of its value. */
    fun js(script: String): String? {
        val latch = CountDownLatch(1)
        val out = AtomicReference<String?>()
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            Engine.eval(script) {
                out.set(it)
                latch.countDown()
            }
        }
        latch.await(30, TimeUnit.SECONDS)
        return out.get()
    }

    class Client(val browser: MediaBrowserCompat, val controller: MediaControllerCompat)

    /** Connect to the app's media browser service the way the car does. */
    fun connect(): Client {
        val latch = CountDownLatch(1)
        val ref = AtomicReference<MediaBrowserCompat>()
        val failed = AtomicReference<String?>()
        onMain {
            val b = MediaBrowserCompat(
                context, ComponentName(context, VoiceService::class.java),
                object : MediaBrowserCompat.ConnectionCallback() {
                    override fun onConnected() = latch.countDown()
                    override fun onConnectionFailed() {
                        failed.set("connection failed")
                        latch.countDown()
                    }
                },
                null,
            )
            ref.set(b)
            b.connect()
        }
        if (!latch.await(60, TimeUnit.SECONDS)) throw AssertionError("media browser did not connect")
        failed.get()?.let { throw AssertionError(it) }
        val controller = onMain { MediaControllerCompat(context, ref.get().sessionToken) }
        return Client(ref.get(), controller)
    }

    /** The children of the browse root, as the car would list them. */
    fun children(client: Client, timeoutMs: Long = 90_000): List<MediaBrowserCompat.MediaItem> {
        val latch = CountDownLatch(1)
        val out = AtomicReference<List<MediaBrowserCompat.MediaItem>>()
        val cb = object : MediaBrowserCompat.SubscriptionCallback() {
            override fun onChildrenLoaded(parentId: String, children: MutableList<MediaBrowserCompat.MediaItem>) {
                out.set(ArrayList(children))
                latch.countDown()
            }

            override fun onError(parentId: String) {
                latch.countDown()
            }
        }
        val root = onMain { client.browser.root }
        onMain { client.browser.subscribe(root, cb) }
        val ok = latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        onMain { client.browser.unsubscribe(root, cb) }
        if (!ok || out.get() == null) throw AssertionError("no answer from the browse tree")
        return out.get()
    }
}
