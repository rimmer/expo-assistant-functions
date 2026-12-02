package expo.modules.appfunctions

import android.content.Context
import android.os.PowerManager
import androidx.appfunctions.AppFunctionAppUnknownException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

class AppFunctionsModule : Module() {
    companion object {
        @Volatile
        var instance: AppFunctionsModule? = null
            private set

        private val lifecycleLock = Any()
        private var readySignal: CompletableDeferred<Unit> = CompletableDeferred()

        private data class PendingCall(
            val module: AppFunctionsModule,
            val deferred: CompletableDeferred<String>,
        )
        private val pendingCalls = ConcurrentHashMap<String, PendingCall>()
        private val activeInvocations = AtomicInteger()

        private const val WAKE_LOCK_TAG = "expo:appFunctionInvoke"
        private const val WAKE_LOCK_GRACE_MS = 5_000L

        @JvmStatic
        fun isReady(): Boolean = synchronized(lifecycleLock) {
            instance != null && readySignal.isCompleted
        }

        private fun markReady(module: AppFunctionsModule) = synchronized(lifecycleLock) {
            if (instance === module) readySignal.complete(Unit)
        }

        private suspend fun awaitReady(timeoutMs: Long): AppFunctionsModule? {
            val signal = synchronized(lifecycleLock) { readySignal }
            return withTimeoutOrNull(timeoutMs) {
                signal.await()
                synchronized(lifecycleLock) { instance }
            }
        }

        // Called from generated *Impl classes. Stays suspend end-to-end so the
        // Jetpack AppFunction coroutine never blocks the main thread (default
        // dispatcher for @AppFunction methods).
        @JvmStatic
        suspend fun invokeFromAppFunction(
            context: Context,
            name: String,
            params: Map<String, Any?>,
        ): String {
            activeInvocations.incrementAndGet()
            val app = context.applicationContext
            val waitMs = ExpoAssistantFunctionsConfig.waitForModuleMs(app)
            // Cold start plus the request may outlive the caller's foreground
            // window; keep the CPU awake for both so the headless JS task can
            // answer. The timeout bounds the lock even if release is missed.
            val wakeLock =
                runCatching {
                    app.getSystemService(PowerManager::class.java)
                        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
                        ?.apply {
                            acquire(
                                waitMs +
                                    ExpoAssistantFunctionsConfig.invokeTimeoutMs(app) +
                                    WAKE_LOCK_GRACE_MS,
                            )
                        }
                }.getOrNull()
            try {
                // A live React instance can still be headless; start a task for
                // every invocation without launching an Activity or Android service.
                AppFunctionHeadlessService.start(app)

                val module = awaitReady(waitMs)
                    ?: return """{"error":{"code":"APP_STARTING","message":"App is still starting. Please retry in a few seconds."}}"""

                return module.invokeFunctionAsync(name, params, app)
            } finally {
                if (wakeLock?.isHeld == true) {
                    wakeLock.release()
                }
                activeInvocations.decrementAndGet()
            }
        }

        @JvmStatic
        suspend fun invokeForAppFunction(
            context: Context,
            name: String,
            params: Map<String, Any?>,
        ): String {
            val envelope = JSONObject(invokeFromAppFunction(context, name, params))
            if (envelope.has("error")) {
                throw AppFunctionAppUnknownException(envelope.getJSONObject("error").toString())
            }
            val result = envelope.get("result")
            return when (result) {
                is String -> JSONObject.quote(result)
                else -> result.toString()
            }
        }

        @JvmStatic
        suspend fun invokeForStringArrayAppFunction(
            context: Context,
            name: String,
            params: Map<String, Any?>,
        ): List<String> {
            val envelope = JSONObject(invokeFromAppFunction(context, name, params))
            if (envelope.has("error")) {
                throw AppFunctionAppUnknownException(envelope.getJSONObject("error").toString())
            }
            val result = envelope.opt("result")
            if (result !is JSONArray) {
                throw AppFunctionAppUnknownException("Expected a string array result")
            }
            return List(result.length()) { index ->
                val value = result.get(index)
                if (value !is String) {
                    throw AppFunctionAppUnknownException("Expected a string at result index $index")
                }
                value
            }
        }

        @JvmStatic
        fun completeCall(callId: String, resultJson: String) {
            pendingCalls.remove(callId)?.deferred?.complete(resultJson)
        }
    }

    override fun definition() = ModuleDefinition {
        Name("AppFunctions")

        Events("onFunctionCall", "onFunctionCallCancelled")

        synchronized(lifecycleLock) {
            if (instance !== this@AppFunctionsModule) {
                if (instance != null) readySignal = CompletableDeferred()
                instance = this@AppFunctionsModule
            }
        }

        OnDestroy {
            synchronized(lifecycleLock) {
                if (instance === this@AppFunctionsModule) {
                    instance = null
                    readySignal.complete(Unit)
                    readySignal = CompletableDeferred()
                }
            }
            pendingCalls.forEach { (callId, call) ->
                if (call.module === this@AppFunctionsModule && pendingCalls.remove(callId, call)) {
                    call.deferred.complete(
                        """{"error":{"code":"BRIDGE_DESTROYED","message":"App Functions bridge was destroyed"}}"""
                    )
                }
            }
        }

        Function("setBridgeReady") {
            markReady(this@AppFunctionsModule)
        }

        Function("isFunctionCallValid") { callId: String ->
            pendingCalls.containsKey(callId)
        }

        Function("hasActiveFunctionCalls") {
            activeInvocations.get() > 0
        }

        // Synchronous JSI/TurboModule entry point: completes the deferred set
        // up by invokeFunctionAsync without a thread hop.
        Function("handleFunctionResult") { callId: String, resultJson: String ->
            completeCall(callId, resultJson)
            Unit
        }
    }

    private suspend fun invokeFunctionAsync(
        name: String,
        params: Map<String, Any?>,
        hostContext: Context,
    ): String {
        val callId = UUID.randomUUID().toString()
        val deferred = CompletableDeferred<String>()
        val pending = PendingCall(this, deferred)
        synchronized(lifecycleLock) {
            if (instance !== this) {
                return """{"error":{"code":"BRIDGE_DESTROYED","message":"App Functions bridge was destroyed"}}"""
            }
            pendingCalls[callId] = pending
        }
        var delivered = false

        return try {
            sendEvent(
                "onFunctionCall",
                mapOf(
                    "callId" to callId,
                    "functionName" to name,
                    "params" to params,
                ),
            )

            val timeoutMs = ExpoAssistantFunctionsConfig.invokeTimeoutMs(hostContext)
            val result = withTimeoutOrNull(timeoutMs) { deferred.await() }
            if (result != null) {
                delivered = true
                result
            } else {
                """{"error":{"code":"FUNCTION_TIMEOUT","message":"Function call timed out"}}"""
            }
        } finally {
            pendingCalls.remove(callId, pending)
            if (!delivered) {
                deferred.cancel()
                sendEvent("onFunctionCallCancelled", mapOf("callId" to callId))
            }
        }
    }
}
