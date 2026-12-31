package app.earshot.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** The buttons on the notification. Not exported: only this app's own notification can send these. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            MUTE -> Engine.setMuted(true)
            UNMUTE -> Engine.setMuted(false)
            LEAVE -> Engine.leave()
        }
    }

    companion object {
        const val MUTE = "app.earshot.android.action.MUTE"
        const val UNMUTE = "app.earshot.android.action.UNMUTE"
        const val LEAVE = "app.earshot.android.action.LEAVE"
    }
}
