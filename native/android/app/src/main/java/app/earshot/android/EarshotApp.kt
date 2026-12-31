package app.earshot.android

import android.app.Application

class EarshotApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Engine.init(this)
        MediaHub.init(this)
        // A room came up: keep it alive in a foreground service. The service stops itself when it ends.
        Engine.addListener { s -> if (s.live) VoiceService.start(this) }
    }
}
