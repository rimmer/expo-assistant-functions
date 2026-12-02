// Use dynamic require to avoid TypeScript resolution issues with Bun's workspace layout
const { AppRegistry, Platform } = require("react-native");
const { requireNativeModule } = require("expo-modules-core");

const nativeModule =
	Platform.OS === "ios"
		? requireNativeModule("ExpoAppIntents")
		: requireNativeModule("AppFunctions");

export interface FunctionParameter {
	description?: string;
	name: string;
	required?: boolean;
	type: "string" | "number" | "boolean" | "enum" | "object";
	values?: string[];
}

export interface FunctionReturn {
	description?: string;
	/** Use "string[]" for a native list of strings on iOS and Android. */
	type: string;
}

export interface FunctionDefinition {
	/** Caller access required when prebuilding Android. */
	android?: { accessLevel: "SELF" | "SYSTEM" | "ANDROID_TRUSTED" };
	/** Explicitly expose this function to iOS App Intents and App Shortcuts. */
	ios?: {
		/** Defaults to requiring local device authentication. */
		authenticationPolicy?: "requiresLocalDeviceAuthentication" | "alwaysAllowed";
		/** Bring the app to the foreground before running this intent. Defaults to false. */
		openAppWhenRun?: boolean;
		/** 1–10 invocation phrases, each containing {applicationName}. */
		phrases: string[];
		/** Display title for the App Shortcut. Defaults to the function name. */
		shortTitle?: string;
		/** SF Symbols name for the App Shortcut icon. Defaults to "app". */
		systemImageName?: string;
		/** Display title for the App Intent. Defaults to the generated title. */
		title?: string;
	};
	description?: string;
	name: string;
	parameters?: FunctionParameter[];
	returns?: FunctionReturn;
}

export interface FunctionCallEvent {
	callId: string;
	functionName: string;
	params: Record<string, unknown>;
	/** Aborted when the native invocation is cancelled or times out. */
	signal: AbortSignal;
	/** Check immediately before side effects; this is not an atomic authorization guard. */
	isValid: () => boolean;
}

export type FunctionHandler = (event: FunctionCallEvent) => Promise<unknown>;

// Base interface — augmented by config plugin during prebuild
export interface AppFunctionMap {}

const isIOS = Platform.OS === "ios";
const isAndroid = Platform.OS === "android";

type ActiveHeadless = {
	inflight: number;
	checkIdle: () => void;
};

const headlessSessions = new Set<ActiveHeadless>();

function armHeadlessSession(resolve: () => void): void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const session: ActiveHeadless = {
		inflight: 0,
		checkIdle: () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (session.inflight === 0 && !nativeModule.hasActiveFunctionCalls()) {
					headlessSessions.delete(session);
					resolve();
				} else {
					session.checkIdle();
				}
			}, 50);
		},
	};
	headlessSessions.add(session);
	session.checkIdle();
}

function headlessBridgeCallStart(): () => void {
	const sessions = [...headlessSessions];
	for (const session of sessions) session.inflight++;
	return () => {
		for (const session of sessions) {
			session.inflight--;
			if (session.inflight === 0) session.checkIdle();
		}
	};
}

function sendResult(callId: string, result: unknown): void {
	if (isIOS) {
		nativeModule.completeIntent(callId, { value: result });
	} else {
		nativeModule.handleFunctionResult(callId, JSON.stringify({ result: result ?? null }));
	}
}

function sendError(callId: string, error: unknown): void {
	const value = error && typeof error === "object" ? error as {
		code?: unknown; message?: unknown; details?: unknown;
	} : {};
	const message = typeof value.message === "string" ? value.message :
		typeof error === "string" ? error : "Unknown error";
	const structured = {
		code: typeof value.code === "string" ? value.code : "FUNCTION_ERROR",
		message,
		...(value.details === undefined ? {} : { details: value.details }),
	};
	if (isIOS) {
		let serialized: string;
		try {
			serialized = JSON.stringify(structured);
		} catch {
			// Details may contain circular references or values such as BigInt.
			serialized = JSON.stringify({ code: structured.code, message: structured.message });
		}
		nativeModule.failIntent(callId, serialized);
	} else {
		nativeModule.handleFunctionResult(callId, JSON.stringify({
			error: structured,
		}));
	}
}

const activeCalls = new Map<string, { cancel: () => void }>();
if (isAndroid || isIOS) {
	nativeModule.addListener(isIOS ? "onIntentCancelled" : "onFunctionCallCancelled", ({ callId }: { callId: string }) => {
		activeCalls.get(callId)?.cancel();
	});
}

const handlers = new Map<string, FunctionHandler>();

// Register the native event listener immediately (works in headless mode too)
const eventName = isIOS ? "onIntent" : "onFunctionCall";
nativeModule.addListener(
	eventName,
	(event: {
		id?: string;
		callId?: string;
		name?: string;
		functionName?: string;
		parameters?: Record<string, unknown>;
		params?: Record<string, unknown>;
	}) => {
		const functionName = event.name ?? event.functionName ?? "";
		const callId = event.id ?? event.callId ?? "";
		const params = event.parameters ?? event.params ?? {};

		const controller = new AbortController();
		const endHeadless = isAndroid ? headlessBridgeCallStart() : () => {};
		let finished = false;
		const finish = (): void => {
			if (finished) return;
			finished = true;
			activeCalls.delete(callId);
			endHeadless();
		};
		const isValid = (): boolean =>
			!finished && !controller.signal.aborted &&
			(isIOS ? nativeModule.isIntentValid(callId) : !isAndroid || nativeModule.isFunctionCallValid(callId));
		activeCalls.set(callId, {
			cancel: () => {
				controller.abort();
				finish();
			},
		});

		const handler = handlers.get(functionName) ?? handlers.get("*");
		Promise.resolve().then(() => {
			if (!isValid()) return;
			if (!handler) {
				throw new Error(
					`No handler registered for "${functionName}". Available: ${[...handlers.keys()].join(", ")}`
				);
			}
			return handler({ functionName, callId, params, signal: controller.signal, isValid });
		}).then((result) => {
			if (isValid()) sendResult(callId, result);
		}).catch((error: unknown) => {
			if (isValid()) sendError(callId, error);
		}).finally(finish);
	}
);

export function on(functionName: string, handler: FunctionHandler): () => void {
	handlers.set(functionName, handler);
	if (isAndroid || isIOS) nativeModule.setBridgeReady();
	return () => {
		handlers.delete(functionName);
	};
}

export function off(functionName: string): void {
	handlers.delete(functionName);
}

// Auto-register the task at module initialization so it can run without an Activity.
if (isAndroid) {
	// taskProvider must return (taskData) => Promise — see AppRegistry.startHeadlessTask
	AppRegistry.registerHeadlessTask(
		"AppFunctionHeadlessTask",
		() => (_taskData: unknown) =>
			new Promise<void>((resolve) => armHeadlessSession(resolve))
	);
}

/**
 * Registers App Function handlers that work both when the app is in the foreground
 * and when it's in cold-start (headless mode). Call this at module load time (not
 * inside a React component) so handlers are available even before the UI renders.
 *
 * @param registerFn A function that calls `on()` to register each function handler,
 *                   and returns an optional cleanup function.
 */
export function registerHeadlessHandlers(
	registerFn: () => (() => void) | void
): void {
	registerFn();
	if (isAndroid || isIOS) nativeModule.setBridgeReady();
}

export function createTypedHandler<
  T extends { [K in keyof T]: { params: unknown; result: unknown } },
>(
	fnHandlers: {
		[K in keyof T & string]?: (
			params: T[K]["params"], event: FunctionCallEvent
		) => Promise<T[K]["result"]>;
	}
): FunctionHandler {
	return (event) => {
		const fnHandler = fnHandlers[event.functionName as keyof T & string];
		if (!fnHandler) {
			throw new Error(`Unknown function: ${event.functionName}`);
		}
		return fnHandler(event.params as T[keyof T & string]["params"], event);
	};
}

// Backward-compatible API

export function setFunctionHandler(handler: FunctionHandler): void {
	handlers.set("*", handler);
	if (isAndroid || isIOS) nativeModule.setBridgeReady();
}

export function clearFunctionHandler(): void {
	handlers.clear();
}

/** @internal */
export function handleFunctionResult(callId: string, result: unknown): void {
	sendResult(callId, result);
}

export function addFunctionListener(handler: FunctionHandler): void {
	setFunctionHandler(handler);
}

export function removeFunctionListener(): void {
	clearFunctionHandler();
}
