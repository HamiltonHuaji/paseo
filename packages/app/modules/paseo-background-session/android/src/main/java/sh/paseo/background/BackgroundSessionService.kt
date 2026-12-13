package sh.paseo.background

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.util.UUID

class BackgroundSessionService : Service() {
  val serviceId = UUID.randomUUID().toString()
  var deadline = 0L
    private set
  private val handler = Handler(Looper.getMainLooper())
  private val expire = object : Runnable {
    override fun run() {
      val remaining = deadline - SystemClock.elapsedRealtime()
      if (remaining <= 0L) stopSelf()
      else handler.postDelayed(this, minOf(remaining, 30_000L))
    }
  }
  private var wakeLock: PowerManager.WakeLock? = null
  private var taskContext: HeadlessJsTaskContext? = null
  private var taskId: Int? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == STOP || foreground || reactContext == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    if (taskId != null) return START_NOT_STICKY
    deadline = intent?.getLongExtra(DEADLINE, 0L) ?: 0L
    val duration = deadline - SystemClock.elapsedRealtime()
    if (duration <= 0L || duration > MAX_DURATION_MS) {
      stopSelf()
      return START_NOT_STICKY
    }
    val manager = getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL, getString(R.string.paseo_background_channel), NotificationManager.IMPORTANCE_LOW)
    )
    val stop = PendingIntent.getService(
      this, 0, Intent(this, BackgroundSessionService::class.java).setAction(STOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val notification = Notification.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_notify_sync)
      .setContentTitle(getString(R.string.paseo_background_title))
      .setContentText(getString(R.string.paseo_background_body, (duration + 59_999L) / 60_000L))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(Notification.CATEGORY_SERVICE)
      .addAction(Notification.Action.Builder(null, getString(R.string.paseo_background_stop), stop).build())
    packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
      notification.setContentIntent(PendingIntent.getActivity(
        this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      ))
    }
    startForeground(NOTIFICATION_ID, notification.build())
    instance = this
    lastError = null
    // HeadlessJsTaskService shares a static wake lock with the viewer proxy.
    // This service owns a bounded lock so stopping either service cannot release the other's.
    wakeLock = getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Paseo:BackgroundSession")
      .apply { setReferenceCounted(false); acquire(minOf(duration, 30_000L)) }
    // Handler delays pause in deep sleep; recheck elapsed time soon after waking.
    handler.postDelayed(expire, minOf(duration, 30_000L))
    taskContext = HeadlessJsTaskContext.getInstance(requireNotNull(reactContext))
    taskId = taskContext?.startTask(HeadlessJsTaskConfig(
      "PaseoBackgroundSession",
      Arguments.createMap().apply { putString("serviceId", serviceId) },
      duration + 5_000L,
      true
    ))
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    stopSelf()
  }

  override fun onDestroy() {
    handler.removeCallbacks(expire)
    taskId?.let { taskContext?.finishTask(it) }
    taskId = null
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    if (instance === this) instance = null
    eventSink?.invoke(serviceId)
    stopForeground(STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }

  companion object {
    const val DEADLINE = "deadline"
    const val MAX_DURATION_MS = 60 * 60_000L
    private const val STOP = "sh.paseo.background.STOP"
    private const val CHANNEL = "paseo-background-session"
    private const val NOTIFICATION_ID = 2
    @Volatile var instance: BackgroundSessionService? = null
    @Volatile var reactContext: ReactContext? = null
    @Volatile var foreground = true
    @Volatile var lastError: String? = null
    @Volatile var eventSink: ((String) -> Unit)? = null
  }
}
