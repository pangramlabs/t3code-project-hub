package expo.modules.t3hubvoice

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.PowerManager
import android.provider.Settings

// Only an existing, foreground-started call can own this service. A stale
// PendingIntent or a process restart cannot construct an audio session.
class HubCallService : Service() {
  companion object {
    private const val CHANNEL = "hub-voice"
    private const val NOTIFICATION = 0x543343

    @Volatile internal var owner: HubMedia? = null

    private fun lockedControlsVisible(context: Context): Boolean = runCatching {
      val resolver = context.contentResolver
      val manager = context.getSystemService(NotificationManager::class.java)
      if (Build.VERSION.SDK_INT < 26 || manager == null) return false
      val channel = manager.getNotificationChannel(CHANNEL) ?: return false
      manager.areNotificationsEnabled() &&
        channel.importance >= NotificationManager.IMPORTANCE_LOW &&
        Settings.Secure.getInt(resolver, "lock_screen_show_notifications") == 1 &&
        Settings.Secure.getInt(resolver, "lock_screen_allow_private_notifications") == 1 &&
        // The channel stores VISIBILITY_NO_OVERRIDE unless the user changed it; our
        // notification itself is VISIBILITY_PUBLIC, so both show Mute/End when locked.
        channel.lockscreenVisibility in setOf(
          Notification.VISIBILITY_PUBLIC,
          NotificationManager.VISIBILITY_NO_OVERRIDE,
        )
    }.getOrDefault(false)

    private fun unlocked(context: Context): Boolean = runCatching {
      context.getSystemService(PowerManager::class.java)?.isInteractive == true &&
        context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == false
    }.getOrDefault(false)

    fun available(context: Context): Boolean = runCatching {
      val manager = context.getSystemService(NotificationManager::class.java) ?: return false
      val enabled = Build.VERSION.SDK_INT < 26 ||
        manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
      val intent = Intent(context, HubCallService::class.java)
      enabled && manager.areNotificationsEnabled() &&
        context.packageManager.resolveService(intent, 0) != null &&
        (unlocked(context) || lockedControlsVisible(context))
    }.getOrDefault(false)
  }

  private var bound: HubMedia? = null

  private val screenOff = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (!lockedControlsVisible(context)) bound?.command("suspend")
    }
  }

  override fun onCreate() {
    super.onCreate()
    registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF))
  }

  override fun onBind(intent: Intent?) = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val call = owner
    if (call == null || intent == null || intent.getStringExtra("id") != call.id) {
      if (call == null) stopSelf(startId)
      return START_NOT_STICKY
    }
    when (intent.action) {
      "start" -> {
        bound = call
        try {
          startForeground(NOTIFICATION, notification(call))
          call.serviceReady(this)
        } catch (_: RuntimeException) {
          bound = null
          stopSelf(startId)
        }
      }
      "end", "mute", "unmute", "suspend" -> if (bound === call) call.command(intent.action!!)
    }
    return START_NOT_STICKY
  }

  internal fun update(call: HubMedia) {
    if (owner !== call) return
    runCatching {
      requireNotNull(
        getSystemService(NotificationManager::class.java)
      ).notify(NOTIFICATION, notification(call))
    }.onFailure { call.command("suspend") }
  }

  private fun notification(call: HubMedia): Notification {
    val labels = call.labels
    fun pending(key: String): PendingIntent {
      val intent = Intent(this, HubCallService::class.java).setAction(key).putExtra("id", call.id)
      return PendingIntent.getService(
        this,
        call.id.hashCode(),
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      )
    }
    fun action(key: String) = Notification.Action.Builder(null, labels[key], pending(key)).build()
    val manager = requireNotNull(getSystemService(NotificationManager::class.java))
    val builder = if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL, labels["channel"], NotificationManager.IMPORTANCE_LOW)
      )
      Notification.Builder(this, CHANNEL)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    if (Build.VERSION.SDK_INT >= 31) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    return builder.setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setDeleteIntent(pending("suspend"))
      .setOngoing(true).setOnlyAlertOnce(true).setCategory(Notification.CATEGORY_CALL)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setContentTitle(labels["title"]).setContentText(labels[call.status])
      .addAction(action(if (call.muted) "unmute" else "mute"))
      .addAction(action("end")).build()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    bound?.command("end")
  }

  override fun onDestroy() {
    unregisterReceiver(screenOff)
    bound?.command("suspend")
    bound = null
    super.onDestroy()
  }
}
