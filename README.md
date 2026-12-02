# expo-assistant-functions

Expo module for AI-driven app intents. Define app functions in `app.json` and expose them to:

- **Android**: App Functions (Gemini, Google Assistant)
- **iOS**: App Intents (Siri, Shortcuts)

## Install

```bash
npx expo install expo-assistant-functions
```

## Configuration

Add to your `app.json`:

```json
{
  "expo": {
    "plugins": [
      [
        "expo-assistant-functions",
        {
          "android": {
            "appDescription": "App description for AI assistants"
          },
          "functions": [
            {
              "name": "createProject",
              "description": "Creates a new project",
              "android": { "accessLevel": "ANDROID_TRUSTED" },
              "ios": {
                "phrases": ["Create a project in {applicationName}"],
                "systemImageName": "folder.badge.plus",
                "title": "Create a Project",
                "shortTitle": "New Project",
                "openAppWhenRun": true
              },
              "parameters": [
                {
                  "name": "projectName",
                  "type": "string",
                  "description": "Project name"
                }
              ]
            }
          ]
        }
      ]
    ]
  }
}
```

Each function requires `android.accessLevel` (`SELF`, `SYSTEM`, or `ANDROID_TRUSTED`) for Android. Function names, descriptions, parameters, and return types are shared across platforms.

For iOS, add `ios.phrases` to each function you want to expose as an App Intent and App Shortcut; omit `ios` to leave it unexposed. Provide 1–10 explicit phrases, each containing `{applicationName}`. Up to 10 functions can opt in. iOS supports string, number, boolean, and enum parameters and return types (enums are treated as strings), and string-array return types; function and parameter names must be safe identifiers.

Use `"returns": { "type": "string[]" }` for a native list of strings on iOS and Android. The JavaScript handler must return a string array, including `[]` for an empty list.

On iOS, string-array results retain their native list value for Shortcuts and also provide Siri with a dialog: nonempty lists are formatted using the device locale, and empty lists say “No results.” Siri controls the final visual and spoken presentation, so a dialog does not guarantee a particular list UI. The empty-result text is English by default; localize it in the app if needed.

Set `ios.systemImageName` to an SF Symbols name to choose the shortcut icon. It defaults to `app` when omitted.

Use `ios.title` for the App Intent title and `ios.shortTitle` for the App Shortcut title. They default to the title derived from the function name and the function name, respectively; changing either does not change the function identifier. Set `ios.openAppWhenRun` to `true` to have the system open the app for the intent. It defaults to `false`. A handler may start while the app is transitioning to the foreground (`AppState` can be `inactive`); wait for `active` if the operation requires it.

`ios.authenticationPolicy` defaults to `requiresLocalDeviceAuthentication`; `alwaysAllowed` is an explicit, less restrictive opt-in. Local authentication is not authorization at the point of a side effect, and iOS has no Android `SYSTEM` access-level equivalent.

When upgrading an existing iOS project, review any legacy `AppIntents/<function>.swift` files and their Xcode target membership before prebuilding. Preserve handwritten changes and remove obsolete generated sources and their membership; the plugin will not delete files it cannot identify as its own.

### Android Options (timeouts and prewarm)

The generated AndroidX App Functions 1.0 methods use `@AppFunctionDeclaration` and are `suspend fun` so JS calls do not block the main thread.

| `app.json` option | Meta-data | Default | Description |
|---|---|---|---|
| `android.coldStartTimeoutMs` | `WAIT_FOR_MODULE_MS` | `60000` | Max time waiting for the native `AppFunctions` module (RN boot). |
| `android.invokeTimeoutMs` | `INVOKE_TIMEOUT_MS` | `45000` | Max time until JS calls `handleFunctionResult` after `onFunctionCall`. |
| `android.headlessTaskTimeoutMs` | `HEADLESS_TASK_TIMEOUT_MS` | `60000` | Timeout of `HeadlessJsTaskConfig` in `AppFunctionHeadlessService`. |
| `android.prewarmHeadlessOnLaunch` | — | `true` | Prewarms the React Native headless runtime after React Native initializes. |

Example:

```json
{
  "expo": {
    "plugins": [
      [
        "expo-assistant-functions",
        {
          "android": {
            "prewarmHeadlessOnLaunch": true,
            "coldStartTimeoutMs": 90000,
            "invokeTimeoutMs": 45000,
            "headlessTaskTimeoutMs": 90000
          },
          "functions": []
        }
      ]
    ]
  }
}
```

**Note:** the `adb shell cmd app_function execute-app-function` command has a ~30 s limit at the system Binder level; higher `invokeTimeoutMs` values help when the assistant invokes the app directly (without `cmd`). **Prewarm** speeds up the first cold-start invocation.

### Invoke a function via terminal (ADB)

After `expo prebuild` and `expo run:android`, you can invoke a function directly via ADB to test:

```bash
adb shell "cmd app_function execute-app-function \
    --package com.your.package \
    --function expo.modules.appfunctions.generated.BaseExpoAppFunctionService#createProject \
    --parameters '{\"projectName\":\"Project name\"}'"
```

| Parameter | Description |
|---|---|
| `--package` | App `applicationId` (usually `expo.android.package` in `app.json`) |
| `--function` | The indexed ID, e.g. `expo.modules.appfunctions.generated.BaseExpoAppFunctionService#createProject` |
| `--parameters` | JSON object keyed by parameter name |

### Architecture (suspend, non-blocking)

```
cmd app_function ──► AppFunctionService (Jetpack)
                       │  (coroutine; @AppFunction runs on main by default)
                       ▼
               GeneratedImpl.foo  (suspend fun)
                       │
                       ▼
        AppFunctionsModule.invokeFromAppFunction(ctx, name, params)  (suspend)
                       │
                       ├── if (!isReady) AppFunctionHeadlessService.start(...)
                       │   awaitReady(timeout)            ── suspend, no runBlocking
                       ▼
        sendEvent("onFunctionCall", …) ──► JS handler
                                              │
                                              ▼
                            nativeModule.handleFunctionResult(callId, json)
                                              │  (Function/JSI on New Architecture)
                                              ▼
                           pendingCalls[callId].complete(json)  ── resumes coroutine
```

The previous blocking approach (`runBlocking { deferred.await() }` inside a `ContentProvider`) has been removed: the Jetpack function stays suspended on its coroutine, freeing the main thread. This is why the app does not freeze while the function runs.

## Usage

```ts
import { createTypedHandler, addFunctionListener } from "expo-assistant-functions";
import type { AppFunctionMap } from "expo-assistant-functions";

addFunctionListener(
  createTypedHandler<AppFunctionMap>({
    createProject: async ({ projectName }) => {
      // `projectName` is typed as `string`
      return { success: true };
    },
  })
);
```

Or per function:

```ts
import { on } from "expo-assistant-functions";

on("createProject", async ({ params }) => {
  return { success: true };
});
```

On iOS, register handlers at module scope using `on` or `registerHeadlessHandlers`. If the JavaScript runtime is absent, Expo SDK 58+ starts the React host without creating a root view; this requires an app delegate conforming to `ExpoReactNativeFactoryProvider` with an initialized factory. If the provider or factory is unavailable, or on SDK 56 and 57, a cold invocation fails with `RUNTIME_UNAVAILABLE`. Invocations wait up to 25 seconds for JavaScript handlers after startup; cancellation or timeout invalidates the call. Cold-start behavior requires device verification.

Handlers receive a `signal` and `isValid()` for cancellation-aware work. Check validity before side effects, but do not use that check as an authorization or atomicity guarantee: cancellation can race with the effect. For sensitive operations such as opening a door, the consuming app must enforce its own authorization atomically at the actual native side effect or on the server. This package does not provide an atomic side-effect guard.

On iOS, thrown JavaScript errors preserve `code` and JSON-serializable `details` in `NSError.userInfo` as `ExpoAppIntentsCode` and `ExpoAppIntentsDetails`; the message is both the localized description and the user-facing App Intent error resource. Provide an appropriately localized, safe-to-display message: the package does not translate dynamic JavaScript messages, and Siri controls how errors are presented. If details cannot be serialized, the code and message are retained without them.

## How it works

During `expo prebuild`, the config plugin:

1. Reads function definitions from `app.json`
2. Generates Kotlin files for Android (KSP + `androidx.appfunctions`) with `suspend fun` that call the Expo module directly
3. Generates Swift files for opted-in iOS functions (`AppIntents`)
4. Registers `AppFunctionHeadlessService` (cold start) and timeout meta-data
5. Modifies `build.gradle` (Android) to include KSP + App Functions dependencies

## Requirements

- Expo SDK 56+
- Android App Functions builds: `compileSdk` 37+, `targetSdk` 36+, Android Gradle Plugin 9.1+
- Android headless execution requires React Native's New Architecture (`ReactHost`)
- iOS 16+ for App Intents

After upgrading from alpha08, rerun `expo prebuild` and rebuild the app. Remove manual alpha-era service declarations and dependencies. Each function requires an explicit `android.accessLevel`.

## Testing on Android (terminal / ADB)

Android exposes shell commands to list and execute App Functions on the device. This confirms that `prebuild` generated the metadata and the system indexed your app's functions. Listing is the recommended verification step in the [official documentation](https://developer.android.com/ai/appfunctions).

1. Connect a **device or emulator** with API 36+ and confirm `adb` sees it: `adb devices`.
2. Install the app build on the device (e.g. `npx expo run:android` after `expo prebuild`).

### List registered functions

```bash
adb shell cmd app_function list-app-functions
```

In the output, look for the app **package** (`applicationId`, usually `expo.android.package` in `app.json`) and function identifiers. If the list is large, filter on your machine:

```bash
adb shell cmd app_function list-app-functions | grep com.your.package
```

### Invoke (execute) a function

Use `execute-app-function` with the app package, function identifier (as shown in the listing or the pattern below), and a JSON of parameters. The `--parameters` format follows what the system expects for each type (for `string`, it is usually a map of name → list of values).

**Function identifier (`--function`):** for a function declared with `"name": "createProject"` in the plugin, the generated implementation lives at `expo.modules.appfunctions.generated.CreateProjectImpl` and the method is `createProject`, i.e.:

`expo.modules.appfunctions.generated.CreateProjectImpl#createProject`

Replace `CreateProject` / `createProject` with the **PascalCase** of the `*Impl` class and the **camelCase** function name from `app.json`.

Full example (adjust package, function, and parameters to your app):

```bash
adb shell "cmd app_function execute-app-function \
    --package com.saymondamasio95.nossocusto \
    --function expo.modules.appfunctions.generated.CreateProjectImpl#createProject \
    --parameters '{\"projectName\":[\"Project name\"]}'"
```

**Notes:**

- The `adb shell` with outer quotes prevents the host shell from splitting the JSON with spaces or braces.
- Escape double quotes inside JSON (`\"`) as in the example.
- The app must be **installed**; in some scenarios it is best to have it open or in the background so the JavaScript handler is registered.

### Script in this repository

For module development, there is a script that only lists functions:

```bash
npm run verify:android-app-functions
```

## License

MIT
