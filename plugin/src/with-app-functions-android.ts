import {
	AndroidConfig,
	type ConfigPlugin,
	withAndroidManifest,
	withAppBuildGradle,
	withDangerousMod,
	withProjectBuildGradle,
} from "expo/config-plugins";
import type { AppFunctionsPluginProps } from "./app-functions.types";
import { generateAppFunctionsKotlin } from "./with-generated-sources";

const { getMainApplicationOrThrow } = AndroidConfig.Manifest;

const PREWARM_REGION_START = "// expo-assistant-functions prewarm start";
const PREWARM_REGION_END = "// expo-assistant-functions prewarm end";
const MARKED_PREWARM_REGION = new RegExp(
	`${PREWARM_REGION_START}[\\s\\S]*?${PREWARM_REGION_END}\\n?`,
	"gm",
);
const IMPORT_APP_FUNCTION_HEADLESS =
	"import expo.modules.appfunctions.AppFunctionHeadlessService";

const ASSISTANT_FUNCTIONS_META_KEYS = [
	"expo.modules.appfunctions.WAIT_FOR_MODULE_MS",
	"expo.modules.appfunctions.INVOKE_TIMEOUT_MS",
	"expo.modules.appfunctions.HEADLESS_TASK_TIMEOUT_MS",
] as const;

function applyAssistantFunctionsMetaData(
	mainApp: AndroidConfig.Manifest.ManifestApplication,
	props: AppFunctionsPluginProps,
): void {
	const waitMs = props.android?.coldStartTimeoutMs ?? 60_000;
	const invokeMs = props.android?.invokeTimeoutMs ?? 45_000;
	const headlessMs = props.android?.headlessTaskTimeoutMs ?? 60_000;

	const mainAppAny = mainApp as Record<string, unknown>;
	const existingMeta = (mainAppAny["meta-data"] ?? []) as Array<{
		$?: Record<string, string>;
	}>;
	const keySet = new Set<string>(ASSISTANT_FUNCTIONS_META_KEYS);
	const filtered = existingMeta.filter(
		(m) => !keySet.has(m.$?.["android:name"] ?? ""),
	);
	const injected = [
		{
			$: {
				"android:name": "expo.modules.appfunctions.WAIT_FOR_MODULE_MS",
				"android:value": String(waitMs),
			},
		},
		{
			$: {
				"android:name": "expo.modules.appfunctions.INVOKE_TIMEOUT_MS",
				"android:value": String(invokeMs),
			},
		},
		{
			$: {
				"android:name": "expo.modules.appfunctions.HEADLESS_TASK_TIMEOUT_MS",
				"android:value": String(headlessMs),
			},
		},
	];
	mainAppAny["meta-data"] = [...filtered, ...injected];
}

function ensurePrewarmInMainApplication(
	src: string,
	enablePrewarm: boolean,
): string {
	let result = src.replace(MARKED_PREWARM_REGION, "");
	if (!enablePrewarm) {
		result = result.replace(
			new RegExp(`^${IMPORT_APP_FUNCTION_HEADLESS}\\n`, "m"),
			"",
		);
		return result;
	}

	if (!result.includes(IMPORT_APP_FUNCTION_HEADLESS)) {
		const lifecycleImport = "import expo.modules.ApplicationLifecycleDispatcher";
		if (result.includes(lifecycleImport)) {
			result = result.replace(
				lifecycleImport,
				`${lifecycleImport}\n${IMPORT_APP_FUNCTION_HEADLESS}`,
			);
		} else {
			const lastImport = result.lastIndexOf("import ");
			const endOfImport = result.indexOf("\n", lastImport) + 1;
			result = `${result.slice(0, endOfImport)}${IMPORT_APP_FUNCTION_HEADLESS}\n${result.slice(endOfImport)}`;
		}
	}

	const initAnchor = /^([ \t]*loadReactNative\(this\)[ \t]*)$/m;
	if (!initAnchor.test(result)) {
		throw new Error("expo-assistant-functions: cannot locate loadReactNative(this) in MainApplication; disable android.prewarmHeadlessOnLaunch or initialize prewarming after React Native manually");
	}
	result = result.replace(
		initAnchor,
		`$1
    ${PREWARM_REGION_START}
    AppFunctionHeadlessService.start(this)
    ${PREWARM_REGION_END}`,
	);

	return result;
}

const APPFUNCTIONS_VERSION = "1.0.0";
const KSP_VERSION = "2.2.10-2.0.2";

const KSP_PLUGIN_LINE = 'apply plugin: "com.google.devtools.ksp"';

const SDK_VALIDATION = `// expo-assistant-functions SDK validation
afterEvaluate {
    def compileApi = android.compileSdkVersion?.toString()?.replaceFirst(/^android-/, '')?.tokenize('.')?.first()?.toInteger()
    def targetApi = android.defaultConfig.targetSdkVersion?.apiLevel
    if (compileApi == null || compileApi < 37 || targetApi == null || targetApi < 36) {
        throw new GradleException("expo-assistant-functions requires compileSdk >= 37 and targetSdk >= 36")
    }
}
// expo-assistant-functions SDK validation end`;

const APPFUNCTIONS_IMPL_DEP = `implementation('androidx.appfunctions:appfunctions:${APPFUNCTIONS_VERSION}')`;
const APPFUNCTIONS_KSP_DEP = `ksp('androidx.appfunctions:appfunctions-compiler:${APPFUNCTIONS_VERSION}')`;

function patchAppBuildGradle(contents: string): string {
	let result = contents
		.replace(/^[ \t]*arg\(["']appfunctions:(?:aggregateAppFunctions|generateMetadataFromSchema)["'][^\n]*\n/gm, "")
		.replace(/^[ \t]*(?:implementation|ksp)[ \t]*\(?[ \t]*['"]androidx\.appfunctions:appfunctions(?:-service|-compiler)?(?::[^'"]*)?['"][ \t]*\)?[ \t]*\n/gm, "");
	if (!result.includes(KSP_PLUGIN_LINE)) {
		const lines = result.split("\n");
		const lastApplyIdx = lines.reduce((last, line, idx) =>
			line.trimStart().startsWith("apply plugin:") ? idx : last, -1);
		lines.splice(lastApplyIdx + 1, 0, KSP_PLUGIN_LINE);
		result = lines.join("\n");
	}
	const depsBlock = result.lastIndexOf("dependencies {");
	if (depsBlock === -1) throw new Error("expo-assistant-functions: app build.gradle has no dependencies block");
	const insertPoint = result.indexOf("\n", depsBlock) + 1;
	result = `${result.slice(0, insertPoint)}    ${APPFUNCTIONS_IMPL_DEP}\n    ${APPFUNCTIONS_KSP_DEP}\n${result.slice(insertPoint)}`;
	result = result.replace(/\n?\/\/ expo-assistant-functions SDK validation\n(?:afterEvaluate \{[\s\S]*?\n\})(?:\n\/\/ expo-assistant-functions SDK validation end)?\n?/, "");
	result += `\n${SDK_VALIDATION}\n`;
	return result;
}

function patchAndroidManifest(
	manifest: AndroidConfig.Manifest.AndroidManifest,
	props: AppFunctionsPluginProps,
): AndroidConfig.Manifest.AndroidManifest {
	const mainApp = getMainApplicationOrThrow(manifest);
	const mainAppAny = mainApp as Record<string, unknown>;
	const metadataName = "android.app.appfunctions.app_metadata";
	const meta = (mainAppAny["meta-data"] ?? []) as Array<{ $?: Record<string, string> }>;
	mainAppAny["meta-data"] = meta.filter((item) => item.$?.["android:name"] !== metadataName);
	const properties = (mainAppAny.property ?? []) as Array<{ $?: Record<string, string> }>;
	mainAppAny.property = [
		...properties.filter((item) => item.$?.["android:name"] !== metadataName),
		{ $: { "android:name": metadataName, "android:resource": "@xml/app_metadata" } },
	];

	// Drop legacy ContentProvider bridge (replaced by direct suspend call to AppFunctionsModule)
	const providers = (mainAppAny.provider ?? []) as Array<{
		$?: Record<string, string>;
	}>;
	const filteredProviders = providers.filter(
		(p: { $?: Record<string, string> }) =>
			p.$?.["android:name"] !==
			"expo.modules.appfunctions.AppFunctionBridgeProvider",
	);
	if (filteredProviders.length !== providers.length) {
		mainAppAny.provider = filteredProviders;
	}

	// Register Headless JS service
	const svcArr = (mainAppAny.service ?? []) as Array<{
		$?: Record<string, string>;
	}>;
	const serviceName = "expo.modules.appfunctions.generated.ExpoAppFunctionService";
	const retainedServices = svcArr.filter((service) => service.$?.["android:name"] !== serviceName);
	for (const service of retainedServices as Array<{ $?: Record<string, string>; "intent-filter"?: Array<{ action?: Array<{ $?: Record<string, string> }> }> }>) {
		if (service["intent-filter"]?.some((filter) =>
			filter.action?.some((action) => action.$?.["android:name"] === "android.app.appfunctions.AppFunctionService"))) {
			throw new Error("expo-assistant-functions: another AppFunctionService is already registered; only one service per app is supported");
		}
	}
	if (props.functions.length) {
		retainedServices.push({
			$: {
				"android:name": serviceName,
				"android:permission": "android.permission.BIND_APP_FUNCTION_SERVICE",
				"android:exported": "true",
			},
			property: [
				{ $: { "android:name": "android.app.appfunctions.schema", "android:value": "app_functions_schema.xsd" } },
				{ $: { "android:name": "android.app.appfunctions.v2", "android:value": "expo_app_functions.xml" } },
			],
			"intent-filter": [{ action: [{ $: { "android:name": "android.app.appfunctions.AppFunctionService" } }] }],
		} as typeof retainedServices[number]);
	}
	mainAppAny.service = retainedServices;
	const hasHeadless = retainedServices.some(
		(s: { $?: Record<string, string> }) =>
			s.$?.["android:name"] ===
			"expo.modules.appfunctions.AppFunctionHeadlessService"
	);
	if (!hasHeadless) {
		mainAppAny.service = [
			...retainedServices,
			{
				$: {
					"android:name":
						"expo.modules.appfunctions.AppFunctionHeadlessService",
					"android:exported": "false",
				},
			},
		];
	}

	applyAssistantFunctionsMetaData(mainApp, props);

	return manifest;
}


function withGeneratedKotlinSources(
	config: Parameters<ConfigPlugin>[0],
	props: AppFunctionsPluginProps
) {
	return withDangerousMod(config, [
		"android",
		(config) => {
			validateAndroidOptions(props);
			const { rmSync } = require("node:fs");
			const { join } = require("node:path");
			rmSync(join(config.modRequest.projectRoot, "android", "app", "src", "main", "res", "values", "expo_assistant_functions_bools.xml"), { force: true });
			generateAppFunctionsKotlin(config.modRequest.projectRoot, props);
			return config;
		},
	]);
}

function withAppBuildGradleMod(
	config: Parameters<ConfigPlugin>[0],
	_props: AppFunctionsPluginProps
) {
	return withAppBuildGradle(config, (config) => {
		config.modResults.contents = patchAppBuildGradle(
			config.modResults.contents
		);
		return config;
	});
}

function patchProjectBuildGradle(contents: string, kspVersion?: string): string {
	const classpath = /com\.google\.devtools\.ksp:symbol-processing-gradle-plugin:([^'")\s]+)/;
	const existing = contents.match(classpath);
	if (existing) {
		if (kspVersion) {
			return contents.replace(classpath, `com.google.devtools.ksp:symbol-processing-gradle-plugin:${kspVersion}`);
		}
		if (["2.1.20-2.0.1", "2.2.0-2.0.2"].includes(existing[1])) {
			return contents.replace(classpath, `com.google.devtools.ksp:symbol-processing-gradle-plugin:${KSP_VERSION}`);
		}
		return contents;
	}

	const buildscriptIdx = contents.indexOf("buildscript {");
	if (buildscriptIdx !== -1) {
		const depsStart = contents.indexOf("dependencies {", buildscriptIdx);
		if (depsStart !== -1) {
			const insertPoint = contents.indexOf("\n", depsStart) + 1;
			return `${contents.slice(0, insertPoint)}        classpath('com.google.devtools.ksp:symbol-processing-gradle-plugin:${kspVersion ?? KSP_VERSION}')\n${contents.slice(insertPoint)}`;
		}
	}

	throw new Error("expo-assistant-functions: project build.gradle has no buildscript dependencies block for KSP");
}

function withProjectBuildGradleMod(
	config: Parameters<ConfigPlugin>[0],
	props: AppFunctionsPluginProps
) {
	return withProjectBuildGradle(config, (config) => {
		config.modResults.contents = patchProjectBuildGradle(
			config.modResults.contents, props.android?.kspVersion
		);
		return config;
	});
}

function withAndroidManifestMod(
	config: Parameters<ConfigPlugin>[0],
	props: AppFunctionsPluginProps,
) {
	return withAndroidManifest(config, (c) => {
		c.modResults = patchAndroidManifest(c.modResults, props);
		return c;
	});
}

function patchMainApplication(src: string): string {
	return src
		.replace(/^[ \t]*\/\/ expo-assistant-functions AppFunctionConfiguration start[\s\S]*?^[ \t]*\/\/ expo-assistant-functions AppFunctionConfiguration end[ \t]*\n?/gm, "")
		.replace(/^import androidx\.appfunctions\.service\.AppFunctionConfiguration[ \t]*\n/gm, "")
		.replace(/^import expo\.modules\.appfunctions\.generated\.\w+Impl[ \t]*\n/gm, "")
		.replace(/,\s*AppFunctionConfiguration\.Provider\b/g, "")
		.replace(/:\s*AppFunctionConfiguration\.Provider\b/g, "");
}

function withMainApplicationMod(
	config: Parameters<ConfigPlugin>[0],
	props: AppFunctionsPluginProps
) {
	return withDangerousMod(config, [
		"android",
		(config) => {
			const { readFileSync, writeFileSync } = require("node:fs");
			const { join } = require("node:path");
			const { globSync } = require("node:fs");

			const projectRoot = config.modRequest.projectRoot;
			const androidPkg = (
				config as unknown as { android?: { package?: string } }
			).android?.package;

			let mainAppPath: string;

			if (androidPkg) {
				const pkgDir = join(...androidPkg.split("."));
				mainAppPath = join(
					projectRoot,
					"android",
					"app",
					"src",
					"main",
					"java",
					pkgDir,
					"MainApplication.kt"
				);
			} else {
				// Fallback: find MainApplication.kt via glob
				const matches = globSync("**/MainApplication.kt", {
					cwd: join(projectRoot, "android", "app", "src", "main", "java"),
					absolute: true,
				});
				mainAppPath = matches[0] ?? "";
			}

			if (!mainAppPath) {
				return config;
			}

			try {
				const contents = readFileSync(mainAppPath, "utf-8");
				let patched = patchMainApplication(contents);
				patched = ensurePrewarmInMainApplication(
					patched,
					props.android?.prewarmHeadlessOnLaunch !== false,
				);
				if (patched !== contents) {
					writeFileSync(mainAppPath, patched);
				}
			} catch (error) {
				throw new Error(`expo-assistant-functions: cannot update ${mainAppPath}: ${error}`);
			}

			return config;
		},
	]);
}

function validateAndroidOptions(props: AppFunctionsPluginProps): void {
	const legacyKeys = [
		"appDescription", "appfunctionsVersion", "category", "coldStartTimeoutMs",
		"headlessTaskTimeoutMs", "invokeTimeoutMs", "kspVersion", "prewarmHeadlessOnLaunch",
	];
	for (const key of legacyKeys) {
		if (Object.prototype.hasOwnProperty.call(props, key)) {
			const destination = key === "category" ? "remove it (it is no longer supported)" : `move it to android.${key}`;
			throw new Error(`expo-assistant-functions: ${key} is no longer supported at the top level; ${destination}`);
		}
	}
	if (props.android?.appfunctionsVersion && props.android.appfunctionsVersion !== APPFUNCTIONS_VERSION) {
		throw new Error("expo-assistant-functions requires android.appfunctionsVersion 1.0.0");
	}
	for (const fn of props.functions) {
		if (Object.prototype.hasOwnProperty.call(fn, "accessLevel")) {
			throw new Error(`expo-assistant-functions: move ${fn.name}.accessLevel to functions[].android.accessLevel`);
		}
		const access = fn.android?.accessLevel;
		if (access !== "SELF" && access !== "SYSTEM" && access !== "ANDROID_TRUSTED") {
			throw new Error(`Invalid functions[].android.accessLevel for ${fn.name}: ${access}; choose SELF, SYSTEM, or ANDROID_TRUSTED`);
		}
	}
}

const withAppFunctionsAndroid: ConfigPlugin<AppFunctionsPluginProps> = (
	config,
	props
) => {
	let modifiedConfig = config;
	modifiedConfig = withGeneratedKotlinSources(modifiedConfig, props);
	modifiedConfig = withMainApplicationMod(modifiedConfig, props);
	modifiedConfig = withProjectBuildGradleMod(modifiedConfig, props);
	modifiedConfig = withAppBuildGradleMod(modifiedConfig, props);
	modifiedConfig = withAndroidManifestMod(modifiedConfig, props);
	return modifiedConfig;
};

export { withAppFunctionsAndroid };
