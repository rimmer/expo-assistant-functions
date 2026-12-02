// The runtime build runs before the plugin build. Import declarations only so the
// config plugin never loads the React Native runtime while running in Node.
import type { FunctionDefinition } from "../../build/index";
export type { FunctionDefinition, FunctionParameter, FunctionReturn } from "../../build/index";

export interface AppFunctionsPluginProps {
	functions: FunctionDefinition[];
	android?: {
		appDescription?: string;
		appfunctionsVersion?: string;
		/**
		 * Max time to wait for the native AppFunctions module (cold start / RN init).
		 * Injected as application meta-data `expo.modules.appfunctions.WAIT_FOR_MODULE_MS`.
		 * @default 60000
		 */
		coldStartTimeoutMs?: number;
		/**
		 * Headless JS task timeout (ms) for `AppFunctionHeadlessService` — must cover cold RN bootstrap.
		 * Meta-data: `expo.modules.appfunctions.HEADLESS_TASK_TIMEOUT_MS`.
		 * @default 60000
		 */
		headlessTaskTimeoutMs?: number;
		/**
		 * Max time to wait for JS to call `handleFunctionResult` after `onFunctionCall`.
		 * Meta-data: `expo.modules.appfunctions.INVOKE_TIMEOUT_MS`.
		 * @default 45000
		 */
		invokeTimeoutMs?: number;
		kspVersion?: string;
		/**
		 * Call `AppFunctionHeadlessService.start` from `Application.onCreate` so RN is warmer
		 * before the first App Function (reduces ANR risk on cold invoke).
		 * @default true
		 */
		prewarmHeadlessOnLaunch?: boolean;
	};
}
