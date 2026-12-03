package com.pollen_robotics.inappbrowser

import android.app.Activity
import android.content.ActivityNotFoundException
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class OpenArgs {
    lateinit var url: String
}

/**
 * Opens a page in a Custom Tab: the user's browser (Chrome by default),
 * shown over the app with a close button. It loads plain-HTTP LAN pages
 * that the app's WebView refuses in release builds (cleartext traffic).
 * Without a Custom Tabs browser, Android opens the default browser instead.
 */
@TauriPlugin
class InAppBrowserPlugin(private val activity: Activity) : Plugin(activity) {

    @Command
    fun open(invoke: Invoke) {
        val args = invoke.parseArgs(OpenArgs::class.java)
        val uri = Uri.parse(args.url)
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            invoke.reject("only http and https pages can be opened")
            return
        }
        activity.runOnUiThread {
            try {
                CustomTabsIntent.Builder()
                    .setShowTitle(true)
                    .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
                    .build()
                    .launchUrl(activity, uri)
                invoke.resolve()
            } catch (e: ActivityNotFoundException) {
                invoke.reject("no browser can open this page")
            }
        }
    }
}
