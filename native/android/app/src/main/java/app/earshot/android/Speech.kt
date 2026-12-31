package app.earshot.android

import android.content.Context
import android.media.AudioAttributes
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.webkit.JavascriptInterface
import java.util.Locale

/**
 * Spoken alerts. The web client speaks through the browser's `speechSynthesis`, which Android's
 * WebView does not provide. [POLYFILL] runs before the page's own scripts and, only when the real
 * thing is missing, defines a small stand-in that hands the text to the phone's speech voice here.
 * The page is not changed and does not know the difference.
 */
class Speech(private val context: Context) : TextToSpeech.OnInitListener {
    private val main = Handler(Looper.getMainLooper())
    private var tts: TextToSpeech? = null
    private var ready = false
    private var failed = false
    private val waiting = ArrayList<Pair<String, Float>>()
    private var serial = 0

    /** What was handed over, newest last. Lets the tests listen in. */
    val spoken = ArrayList<String>()

    @JavascriptInterface
    fun speak(text: String?, rate: Double) {
        val t = (text ?: "").trim()
        if (t.isEmpty()) return
        main.post {
            synchronized(spoken) {
                spoken.add(t)
                while (spoken.size > 40) spoken.removeAt(0)
            }
            if (failed) return@post
            val r = rate.toFloat().coerceIn(0.5f, 2f)
            if (ready) say(t, r)
            else {
                waiting.add(t to r)
                if (tts == null) tts = TextToSpeech(context.applicationContext, this)
            }
        }
    }

    @JavascriptInterface
    fun cancel() {
        main.post {
            waiting.clear()
            if (ready) tts?.stop()
        }
    }

    override fun onInit(status: Int) {
        main.post {
            val engine = tts
            if (status != TextToSpeech.SUCCESS || engine == null) {
                failed = true // no speech voice on this phone: alerts stay on screen only
                waiting.clear()
                return@post
            }
            engine.language = Locale.US
            engine.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            ready = true
            for ((t, r) in waiting) say(t, r)
            waiting.clear()
        }
    }

    private fun say(text: String, rate: Float) {
        val engine = tts ?: return
        engine.setSpeechRate(rate)
        engine.speak(text, TextToSpeech.QUEUE_ADD, null, "earshot-${serial++}")
    }

    companion object {
        const val POLYFILL = """
(function () {
  if (window.top !== window) return;
  if ('speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function') return;
  if (!window.EarshotSpeech) return;
  function Utterance(text) {
    this.text = text == null ? '' : String(text);
    this.lang = '';
    this.rate = 1;
    this.pitch = 1;
    this.volume = 1;
    this.voice = null;
  }
  window.SpeechSynthesisUtterance = Utterance;
  window.speechSynthesis = {
    speaking: false,
    pending: false,
    paused: false,
    native: true,
    speak: function (u) {
      if (!u || u.volume === 0) return;
      try { window.EarshotSpeech.speak(String(u.text || ''), Number(u.rate) || 1); } catch (e) {}
    },
    cancel: function () { try { window.EarshotSpeech.cancel(); } catch (e) {} },
    pause: function () {},
    resume: function () {},
    getVoices: function () { return []; },
    addEventListener: function () {},
    removeEventListener: function () {}
  };
})();
"""
    }
}
