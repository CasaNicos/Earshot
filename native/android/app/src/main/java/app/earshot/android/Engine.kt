package app.earshot.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArrayList

/**
 * A WebView that can be told to keep its page awake. Chromium slows a page's timers once it
 * believes nobody can see it, which is exactly the moment (screen off, or started from the car
 * with no phone screen) that the voice room has to keep sending position and state. While
 * [keepAwake] is set the view always reports itself visible.
 */
@SuppressLint("ViewConstructor")
class EngineWebView(context: Context) : WebView(context) {
    var keepAwake: Boolean = false
        set(value) {
            if (field == value) return
            field = value
            if (value) {
                super.onVisibilityChanged(this, View.VISIBLE)
                super.onWindowVisibilityChanged(View.VISIBLE)
            } else {
                super.onWindowVisibilityChanged(windowVisibility)
            }
        }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(if (keepAwake) View.VISIBLE else visibility)
    }
}

/**
 * The engine: the one WebView that runs the Earshot web client. It belongs to the process, not to
 * an Activity, so a room keeps running with the screen off and Android Auto can start one with no
 * phone screen at all. The Activity borrows the view while it is on screen.
 *
 * Everything here runs on the main thread.
 */
object Engine {
    private const val TAG = "Earshot"
    private const val JOIN_WINDOW_MS = 15_000L
    private const val QUEUE_MAX_AGE_MS = 20_000L

    /** What the visible Activity does for the engine. */
    interface Host {
        val activity: Activity
        fun askPermissions(permissions: Array<String>, done: () -> Unit)
        fun pickFile(params: WebChromeClient.FileChooserParams, callback: ValueCallback<Array<Uri>>): Boolean
        fun onLoadProblem(message: String?)

        /** The web view was thrown away and must be put on screen again. */
        fun onEngineRestart()
    }

    private lateinit var app: Application
    lateinit var prefs: Prefs
        private set
    private lateinit var wrapper: MutableContextWrapper
    private val main = Handler(Looper.getMainLooper())

    private var web: EngineWebView? = null
    private var host: Host? = null
    private var helloSeen = false
    private var loadFailed = false
    private var retryDelay = 4_000L
    private val pending = ArrayDeque<Pair<Long, String>>()
    private val listeners = CopyOnWriteArrayList<(RoomState) -> Unit>()
    private var joiningUntil = 0L
    private var lastCached = ""

    val speech: Speech by lazy { Speech(app) }

    /** Latest state from the page. Starts as what was remembered from the last run, never live. */
    var state: RoomState = RoomState()
        private set

    /** True once the page has reported in since this process started. */
    var stateSeen = false
        private set

    /** Set while the page cannot be loaded (server down, no network, bad certificate). */
    var loadProblem: String? = null
        private set

    val configured: Boolean get() = prefs.server.isNotEmpty()
    val serverOrigin: String get() = Prefs.originOf(prefs.server)

    /** A join was asked for and the room has not come up yet. */
    val joining: Boolean get() = !state.live && SystemClock.elapsedRealtime() < joiningUntil

    fun init(application: Application) {
        app = application
        prefs = Prefs(application)
        wrapper = MutableContextWrapper(application)
        lastCached = prefs.cachedState
        state = RoomState.parse(lastCached)?.copy(live = false) ?: RoomState()
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
    }

    fun addListener(l: (RoomState) -> Unit) {
        listeners.addIfAbsent(l)
    }

    fun removeListener(l: (RoomState) -> Unit) {
        listeners.remove(l)
    }

    /** Tell everyone to look again (a permission changed, a join timed out). */
    fun poke() {
        val s = state
        for (l in listeners) l(s)
    }

    fun has(permission: String): Boolean =
        ContextCompat.checkSelfPermission(app, permission) == PackageManager.PERMISSION_GRANTED

    /** Microphone and location: without them a room cannot work from the car. */
    val permissionsOk: Boolean
        get() = has(Manifest.permission.RECORD_AUDIO) && has(Manifest.permission.ACCESS_FINE_LOCATION)

    /* ------------------------------------------------------------ the web view */

    /** Make sure the page is loading or loaded. False when no server address has been set yet. */
    fun ensureStarted(): Boolean {
        if (!configured) return false
        if (web == null) {
            web = createWebView()
            load()
        }
        return true
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): EngineWebView {
        val w = EngineWebView(wrapper)
        w.setBackgroundColor(ContextCompat.getColor(app, R.color.asphalt))
        w.overScrollMode = View.OVER_SCROLL_NEVER
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setGeolocationEnabled(true)
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = false
            textZoom = 100
            userAgentString = "$userAgentString EarshotAndroid/${BuildConfig.VERSION_NAME}"
        }
        w.addJavascriptInterface(Bridge(), "EarshotNative")
        installSpeech(w)
        w.webViewClient = Client()
        w.webChromeClient = Chrome()
        return w
    }

    /** WebView has no speech voice of its own; give the page the phone's one (see Speech.kt). */
    private fun installSpeech(w: WebView) {
        w.addJavascriptInterface(speech, "EarshotSpeech")
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                WebViewCompat.addDocumentStartJavaScript(w, Speech.POLYFILL, setOf("*"))
            } catch (e: Exception) {
                Log.w(TAG, "speech polyfill not installed", e)
            }
        }
    }

    private fun load() {
        val w = web ?: return
        loadFailed = false
        w.loadUrl(prefs.server + "/")
    }

    fun reload() {
        main.removeCallbacks(retry)
        if (web == null) ensureStarted() else load()
    }

    private val retry = Runnable { if (loadProblem != null) reload() }

    /** Point the app at another server. The profile belongs to the address, so this starts clean there. */
    fun setServer(address: String) {
        if (address.isEmpty() || address == prefs.server) {
            if (address.isNotEmpty()) ensureStarted()
            return
        }
        prefs.server = address
        prefs.lastJoin = ""
        stateSeen = false
        helloSeen = false
        pending.clear()
        setState(RoomState())
        if (web == null) ensureStarted() else load()
    }

    /** Put the web view on screen inside [container]. */
    fun attach(container: ViewGroup, h: Host) {
        host = h
        wrapper.baseContext = h.activity
        if (!ensureStarted()) return
        val w = web ?: return
        if (w.parent !== container) {
            (w.parent as? ViewGroup)?.removeView(w)
            container.addView(w, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        w.requestFocus()
        h.onLoadProblem(loadProblem)
    }

    /** Take the web view off screen again. The page keeps running. */
    fun detach(h: Host) {
        if (host !== h) return
        web?.let { (it.parent as? ViewGroup)?.removeView(it) }
        wrapper.baseContext = app
        host = null
    }

    fun goBack(): Boolean {
        val w = web ?: return false
        if (!w.canGoBack()) return false
        w.goBack()
        return true
    }

    /** Run a script in the page and hand back its JSON result. For the tests and for debugging. */
    fun eval(js: String, done: (String?) -> Unit) {
        val w = web
        if (w == null) done(null) else w.evaluateJavascript(js) { done(it) }
    }

    private fun updateKeepAwake() {
        web?.keepAwake = state.live || joining
    }

    /* ------------------------------------------------------- commands to the page */

    /** Send one command of the web contract: `window.__earshotNative.cmd(name, arg)`. */
    fun cmd(name: String, arg: JSONObject? = null) {
        if (!ensureStarted()) return
        val js = "window.__earshotNative&&window.__earshotNative.cmd(${JSONObject.quote(name)},${arg?.toString() ?: "{}"});"
        if (helloSeen) {
            web?.evaluateJavascript(js, null)
        } else {
            // the page is still loading: hold the command until it says hello
            pending.addLast(SystemClock.elapsedRealtime() to js)
            while (pending.size > 12) pending.removeFirst()
        }
    }

    private fun flushPending() {
        val now = SystemClock.elapsedRealtime()
        while (pending.isNotEmpty()) {
            val (at, js) = pending.removeFirst()
            if (now - at <= QUEUE_MAX_AGE_MS) web?.evaluateJavascript(js, null)
        }
    }

    /** Join a room. [arg] is `{mode, channel?, code?}` as in the web contract. */
    fun join(arg: JSONObject) {
        prefs.lastJoin = arg.toString()
        joiningUntil = SystemClock.elapsedRealtime() + JOIN_WINDOW_MS
        cmd("join", arg)
        updateKeepAwake()
        poke()
        main.removeCallbacks(joinTimeout)
        main.postDelayed(joinTimeout, JOIN_WINDOW_MS + 200)
    }

    private val joinTimeout = Runnable {
        updateKeepAwake()
        poke()
    }

    /** Join the room used last time, or Everyone Nearby. */
    fun joinLast() {
        val last = try {
            if (prefs.lastJoin.isNotEmpty()) JSONObject(prefs.lastJoin) else null
        } catch (e: Exception) {
            null
        }
        join(last ?: JSONObject().put("mode", "everyone"))
    }

    fun leave() = cmd("leave")

    /** The play/pause key: mute or unmute in open mic, start or stop talking in push-to-talk. */
    fun toggleMic() {
        val s = state
        if (!s.live || s.listenOnly) return
        cmd("mediaKey")
        // show it at once; the page confirms a moment later
        setState(s.copy(muted = !s.muted))
    }

    /** Like [toggleMic], but only when it would change something (so the page's cue plays once). */
    fun setMuted(muted: Boolean) {
        if (state.live && !state.listenOnly && state.muted != muted) toggleMic()
    }

    /* ---------------------------------------------------------- state from the page */

    private fun setState(s: RoomState) {
        if (s.live) joiningUntil = 0
        val changed = s != state
        state = s
        updateKeepAwake()
        if (stateSeen) {
            val cache = s.toCacheJson()
            if (cache != lastCached) {
                lastCached = cache
                prefs.cachedState = cache
            }
        }
        if (changed) for (l in listeners) l(s)
    }

    /** Test hook, debug builds only: behave as if the page had just reported this state. */
    fun injectStateForTest(json: String) {
        if (!BuildConfig.DEBUG) return
        val s = RoomState.parse(json) ?: return
        stateSeen = true
        setState(s)
    }

    private fun pageIsOurs(): Boolean = Prefs.originOf(web?.url) == serverOrigin

    /** The object the page sees as `EarshotNative`. Its methods arrive on a WebView thread. */
    private class Bridge {
        @JavascriptInterface
        fun hello() {
            main.post {
                if (!pageIsOurs()) return@post
                helloSeen = true
                flushPending()
            }
        }

        @JavascriptInterface
        fun state(json: String?) {
            main.post {
                if (!pageIsOurs()) return@post
                val s = RoomState.parse(json) ?: return@post
                val first = !stateSeen
                stateSeen = true
                setState(s)
                if (first) poke()
            }
        }
    }

    private fun setLoadProblem(message: String?) {
        if (message != null) loadFailed = true
        if (loadProblem == message) return
        loadProblem = message
        host?.onLoadProblem(message)
        main.removeCallbacks(retry)
        if (message != null) {
            main.postDelayed(retry, retryDelay)
            retryDelay = (retryDelay * 2).coerceAtMost(60_000L)
        } else {
            retryDelay = 4_000L
        }
        poke()
    }

    private class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (Prefs.originOf(url.toString()) == serverOrigin) return false
            // anything outside the server opens in the phone's browser (or dialer, mail app...)
            try {
                val ctx: Context = host?.activity ?: app
                ctx.startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e: Exception) {
                Log.w(TAG, "nothing can open $url")
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            // a fresh page knows nothing: wait for its hello, and any room it was in is gone
            helloSeen = false
            loadFailed = false
            if (state.live) setState(state.copy(live = false, talking = false, count = 0))
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (!loadFailed) setLoadProblem(null)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) setLoadProblem(error.description?.toString() ?: "error ${error.errorCode}")
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
            if (request.isForMainFrame) setLoadProblem("The server answered ${errorResponse.statusCode}")
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            if (Prefs.originOf(error.url) == serverOrigin) setLoadProblem(app.getString(R.string.error_certificate))
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // the page's process died (out of memory, or a crash): throw the view away and start again
            Log.w(TAG, "web renderer gone, crashed=${detail.didCrash()}")
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            if (web === view) web = null
            helloSeen = false
            pending.clear()
            if (state.live) setState(state.copy(live = false, talking = false, count = 0))
            main.post {
                val h = host
                if (h != null) h.onEngineRestart() else ensureStarted()
            }
            return true
        }
    }

    private class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val wantsMic = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
            if (!wantsMic || Prefs.originOf(request.origin.toString()) != serverOrigin) {
                request.deny()
                return
            }
            val answer = {
                if (has(Manifest.permission.RECORD_AUDIO)) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
            }
            val h = host
            if (has(Manifest.permission.RECORD_AUDIO) || h == null) answer()
            else h.askPermissions(arrayOf(Manifest.permission.RECORD_AUDIO)) { answer() }
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            if (Prefs.originOf(origin) != serverOrigin) {
                callback.invoke(origin, false, false)
                return
            }
            val answer = { callback.invoke(origin, has(Manifest.permission.ACCESS_FINE_LOCATION) || has(Manifest.permission.ACCESS_COARSE_LOCATION), false) }
            val h = host
            if (has(Manifest.permission.ACCESS_FINE_LOCATION) || h == null) answer()
            else h.askPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)) { answer() }
        }

        override fun onShowFileChooser(webView: WebView, filePathCallback: ValueCallback<Array<Uri>>, fileChooserParams: FileChooserParams): Boolean {
            return host?.pickFile(fileChooserParams, filePathCallback) ?: false
        }

        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            if (BuildConfig.DEBUG) Log.d(TAG, "page: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
            return true
        }
    }
}
