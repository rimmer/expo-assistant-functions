package expo.modules.appfunctions

import android.content.Context
import android.content.Intent
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.util.concurrent.atomic.AtomicBoolean

class AppFunctionHeadlessService : HeadlessJsTaskService() {

    companion object {
        private const val TASK_NAME = "AppFunctionHeadlessTask"

        fun start(context: Context) {
            val app = context.applicationContext as ReactApplication
            val host = requireNotNull(app.reactHost) {
                "App Functions requires React Native's New Architecture (ReactHost)."
            }
            val appContext = context.applicationContext
            UiThreadUtil.runOnUiThread {
                val timeoutMs = maxOf(
                    ExpoAssistantFunctionsConfig.headlessTaskTimeoutMs(appContext),
                    ExpoAssistantFunctionsConfig.waitForModuleMs(appContext) +
                        ExpoAssistantFunctionsConfig.invokeTimeoutMs(appContext) + 5_000L,
                )
                val config = HeadlessJsTaskConfig(TASK_NAME, Arguments.createMap(), timeoutMs, true)
                val started = AtomicBoolean(false)
                fun startTask(reactContext: ReactContext) {
                    if (started.compareAndSet(false, true)) {
                        HeadlessJsTaskContext.getInstance(reactContext).startTask(config)
                    }
                }
                val listener = object : ReactInstanceEventListener {
                    override fun onReactContextInitialized(reactContext: ReactContext) {
                        host.removeReactInstanceEventListener(this)
                        UiThreadUtil.runOnUiThread { startTask(reactContext) }
                    }
                }
                host.addReactInstanceEventListener(listener)
                val current = host.currentReactContext
                if (current != null) {
                    host.removeReactInstanceEventListener(listener)
                    startTask(current)
                } else {
                    host.start()
                }
            }
        }
    }

    override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig? {
        val taskTimeoutMs = maxOf(
            ExpoAssistantFunctionsConfig.headlessTaskTimeoutMs(this),
            ExpoAssistantFunctionsConfig.waitForModuleMs(this) +
                ExpoAssistantFunctionsConfig.invokeTimeoutMs(this) + 5_000L,
        )
        return HeadlessJsTaskConfig(
            TASK_NAME,
            Arguments.createMap(),
            taskTimeoutMs,
            true, // allowedInForeground
        )
    }
}
