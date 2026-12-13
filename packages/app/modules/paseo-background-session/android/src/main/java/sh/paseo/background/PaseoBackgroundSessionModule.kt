package sh.paseo.background

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PaseoBackgroundSessionModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private val sink: (String) -> Unit = { id -> sendEvent("onStopped", mapOf("serviceId" to id)) }
  private fun preferences() = requireNotNull(appContext.reactContext)
    .getSharedPreferences("paseo-background-session", Context.MODE_PRIVATE)

  private fun stop() {
    appContext.reactContext?.stopService(Intent(appContext.reactContext, BackgroundSessionService::class.java))
  }

  override fun definition() = ModuleDefinition {
    Name("PaseoBackgroundSession")
    Events("onStopped")
    OnCreate {
      BackgroundSessionService.reactContext = appContext.runtime.reactContext
      BackgroundSessionService.eventSink = sink
    }
    OnActivityEntersForeground {
      BackgroundSessionService.foreground = true
      stop()
    }
    OnActivityEntersBackground {
      BackgroundSessionService.foreground = false
      val context = requireNotNull(appContext.reactContext)
      val preferences = preferences()
      val minutes = preferences.getInt("minutes", 60)
      if (minutes > 0 && preferences.getBoolean("hasHosts", false)) {
        val intent = Intent(context, BackgroundSessionService::class.java)
          .putExtra(BackgroundSessionService.DEADLINE, SystemClock.elapsedRealtime() + minutes * 60_000L)
        try {
          context.startForegroundService(intent)
        } catch (error: IllegalStateException) {
          BackgroundSessionService.lastError = error.message ?: error.javaClass.simpleName
          Log.w("PaseoBackgroundSession", "Background session was not allowed", error)
        } catch (error: SecurityException) {
          BackgroundSessionService.lastError = error.message ?: error.javaClass.simpleName
          Log.w("PaseoBackgroundSession", "Background session permission was denied", error)
        }
      }
    }
    OnDestroy {
      stop()
      if (BackgroundSessionService.eventSink === sink) {
        BackgroundSessionService.eventSink = null
        BackgroundSessionService.reactContext = null
      }
    }
    AsyncFunction("configure") { minutes: Int, hasHosts: Boolean? ->
      require(minutes in listOf(0, 15, 30, 60)) { "Unsupported background duration" }
      preferences().edit().apply {
        putInt("minutes", minutes)
        if (hasHosts != null) putBoolean("hasHosts", hasHosts)
      }.apply()
      if (minutes == 0 || hasHosts == false) handler.post { stop() }
    }
    AsyncFunction("getStatus") {
      val context = requireNotNull(appContext.reactContext)
      val service = BackgroundSessionService.instance
      mapOf(
        "serviceId" to service?.serviceId,
        "remainingMs" to (service?.deadline?.minus(SystemClock.elapsedRealtime()) ?: 0L).coerceAtLeast(0L),
        "batteryUnrestricted" to context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName),
        "manufacturer" to Build.MANUFACTURER,
        "error" to BackgroundSessionService.lastError
      )
    }
    AsyncFunction("openBatterySettings") {
      requireNotNull(appContext.reactContext).startActivity(
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
    }
  }
}
