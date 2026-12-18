package com.pollen_robotics.reachy_mini

import android.app.Activity
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

private const val LAN_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"
private const val LAN_ALIAS = "localNetwork"

@TauriPlugin(permissions = [Permission(strings = [LAN_PERMISSION], alias = LAN_ALIAS)])
class LocalNetworkPermissionPlugin(private val host: Activity) : Plugin(host) {
  @Command
  fun prepareLocalConnection(invoke: Invoke) {
    if (Build.VERSION.SDK_INT < 37 || host.applicationInfo.targetSdkVersion < 37) {
      resolve(invoke, "notRequired")
      return
    }
    val connectivity = host.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val caps = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
    // Do not ask on a cellular-only connection. A VPN can hide the
    // underlying transport and Android can still use a local interface.
    if (caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true &&
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) &&
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
      resolve(invoke, "notRequired")
      return
    }
    when (getPermissionState(LAN_ALIAS)) {
      PermissionState.GRANTED -> resolve(invoke, "granted")
      PermissionState.DENIED -> resolve(invoke, "settingsRequired")
      else -> host.runOnUiThread {
        requestPermissionForAlias(LAN_ALIAS, invoke, "localPermissionResult")
      }
    }
  }

  @PermissionCallback
  private fun localPermissionResult(invoke: Invoke) {
    val status = when (getPermissionState(LAN_ALIAS)) {
      PermissionState.GRANTED -> "granted"
      PermissionState.DENIED -> "settingsRequired"
      else -> "denied"
    }
    resolve(invoke, status)
  }

  private fun resolve(invoke: Invoke, status: String) {
    invoke.resolve(JSObject().apply { put("status", status) })
  }
}
