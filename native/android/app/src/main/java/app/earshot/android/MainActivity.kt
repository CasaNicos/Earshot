package app.earshot.android

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * The phone screen. It shows the web client (borrowed from [Engine] while visible), plus three
 * things the web client cannot do for itself: ask where the server is, ask Android for the
 * microphone, location and notification permissions, and say so when the server is unreachable.
 */
class MainActivity : ComponentActivity(), Engine.Host {
    private lateinit var webContainer: ViewGroup
    private lateinit var setupPanel: View
    private lateinit var errorPanel: View
    private var started = false
    private var permissionDone: (() -> Unit)? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    override val activity: Activity get() = this

    private val permissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        if (result[Manifest.permission.RECORD_AUDIO] == false) {
            Toast.makeText(this, R.string.perm_mic_denied, Toast.LENGTH_LONG).show()
        }
        val done = permissionDone
        permissionDone = null
        done?.invoke()
        Engine.poke() // the media session and the car's list depend on what was granted
    }

    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val cb = fileCallback
        fileCallback = null
        cb?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
    }

    private val stateListener: (RoomState) -> Unit = { s -> keepScreenOn(s.live) }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        webContainer = findViewById(R.id.web_container)
        setupPanel = findViewById(R.id.setup_panel)
        errorPanel = findViewById(R.id.error_panel)

        // The page is drawn edge to edge by Android 15 and later: keep it clear of the bars and the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.root)) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        findViewById<Button>(R.id.setup_connect).setOnClickListener { submitServer() }
        findViewById<Button>(R.id.setup_cancel).setOnClickListener { showSetup(false) }
        findViewById<EditText>(R.id.setup_address).setOnEditorActionListener { _, id, _ ->
            if (id == EditorInfo.IME_ACTION_GO || id == EditorInfo.IME_ACTION_DONE) {
                submitServer()
                true
            } else false
        }
        findViewById<Button>(R.id.error_retry).setOnClickListener { Engine.reload() }
        findViewById<Button>(R.id.error_change).setOnClickListener { showSetup(true) }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    setupPanel.visibility == View.VISIBLE && Engine.configured -> showSetup(false)
                    setupPanel.visibility != View.VISIBLE && Engine.goBack() -> Unit
                    else -> moveTaskToBack(true) // never close the page under a live room
                }
            }
        })

        handleIntent(intent)
        if (!Engine.configured) showSetup(true)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        if (BuildConfig.DEBUG) {
            // test hook, debug builds only:  adb shell am start -n app.earshot.android/.MainActivity --es server http://localhost:8600
            val forced = Prefs.normalizeServer(intent.getStringExtra("server") ?: "")
            if (forced.isNotEmpty()) {
                Engine.setServer(forced)
                showSetup(false)
                if (started) Engine.attach(webContainer, this)
            }
        }
        if (intent.action == ACTION_SERVER) showSetup(true)
    }

    override fun onStart() {
        super.onStart()
        started = true
        Engine.addListener(stateListener)
        keepScreenOn(Engine.state.live)
        if (Engine.configured) {
            Engine.attach(webContainer, this)
            explainPermissionsOnce()
        }
    }

    override fun onStop() {
        started = false
        Engine.removeListener(stateListener)
        // The page keeps running without a screen; only the view comes off.
        Engine.detach(this)
        super.onStop()
    }

    override fun onDestroy() {
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        super.onDestroy()
    }

    private fun keepScreenOn(on: Boolean) {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /* ---------------------------------------------------------------- server address */

    private fun showSetup(show: Boolean) {
        setupPanel.visibility = if (show) View.VISIBLE else View.GONE
        findViewById<View>(R.id.setup_error).visibility = View.GONE
        findViewById<View>(R.id.setup_cancel).visibility = if (Engine.configured) View.VISIBLE else View.GONE
        val field = findViewById<EditText>(R.id.setup_address)
        if (show) {
            field.setText(Engine.prefs.server.ifEmpty { BuildConfig.DEFAULT_SERVER })
            field.setSelection(field.text.length)
        } else {
            (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(field.windowToken, 0)
        }
    }

    private fun submitServer() {
        val address = Prefs.normalizeServer(findViewById<EditText>(R.id.setup_address).text.toString())
        if (address.isEmpty()) {
            findViewById<View>(R.id.setup_error).visibility = View.VISIBLE
            return
        }
        val changed = address != Engine.prefs.server
        Engine.setServer(address)
        showSetup(false)
        if (started) Engine.attach(webContainer, this)
        if (!changed) Engine.reload()
        explainPermissionsOnce()
    }

    /* ------------------------------------------------------------------ permissions */

    private fun wantedPermissions(): Array<String> {
        val list = arrayListOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        if (Build.VERSION.SDK_INT >= 33) list.add(Manifest.permission.POST_NOTIFICATIONS)
        if (Build.VERSION.SDK_INT >= 31) list.add(Manifest.permission.BLUETOOTH_CONNECT)
        return list.filter { !Engine.has(it) }.toTypedArray()
    }

    /** First run: say what will be asked and why, then let Android ask. Later asks come from the page. */
    private fun explainPermissionsOnce() {
        if (Engine.prefs.permissionsExplained) return
        val missing = wantedPermissions()
        if (missing.isEmpty()) {
            Engine.prefs.permissionsExplained = true
            return
        }
        Engine.prefs.permissionsExplained = true
        AlertDialog.Builder(this)
            .setTitle(R.string.perm_title)
            .setMessage(R.string.perm_body)
            .setCancelable(false)
            .setPositiveButton(R.string.perm_continue) { _, _ -> askPermissions(missing) {} }
            .show()
    }

    override fun askPermissions(permissions: Array<String>, done: () -> Unit) {
        if (permissionDone != null) {
            // one question at a time: answer this one from what is already granted
            done()
            return
        }
        permissionDone = done
        permissionLauncher.launch(permissions)
    }

    /* -------------------------------------------------------------- engine callbacks */

    override fun pickFile(params: WebChromeClient.FileChooserParams, callback: ValueCallback<Array<Uri>>): Boolean {
        fileCallback?.onReceiveValue(null)
        fileCallback = callback
        return try {
            fileLauncher.launch(params.createIntent())
            true
        } catch (e: ActivityNotFoundException) {
            fileCallback = null
            false
        }
    }

    override fun onLoadProblem(message: String?) {
        errorPanel.visibility = if (message != null) View.VISIBLE else View.GONE
        findViewById<TextView>(R.id.error_server).text = Engine.prefs.server
        findViewById<TextView>(R.id.error_detail).text = message ?: ""
    }

    override fun onEngineRestart() {
        if (started) Engine.attach(webContainer, this)
    }

    companion object {
        const val ACTION_SERVER = "app.earshot.android.SERVER"
    }
}
