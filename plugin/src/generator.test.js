// Run after npm run build: node --test plugin/src/generator.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const xcode = createRequire(require.resolve('@expo/config-plugins/package.json'))('xcode');
const { generateAppFunctionsKotlin } = require('../build/with-generated-sources');
const { withAppFunctionsAndroid } = require('../build/with-app-functions-android');
const { withAppFunctions } = require('../build/with-app-functions');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'appfunctions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  const moduleDir = path.join(root, 'node_modules/expo-assistant-functions');
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(path.join(moduleDir, 'package.json'), '{"name":"expo-assistant-functions"}');
  const expoDir = path.join(root, 'node_modules/expo');
  fs.mkdirSync(expoDir, { recursive: true });
  fs.writeFileSync(path.join(expoDir, 'package.json'), '{"name":"expo","version":"56.0.0"}');
  return root;
}

test('prebuild upgrades legacy generated functions to one service and current metadata', (t) => {
  const root = fixture(t);
  const dir = path.join(root, 'android/app/src/main/java/expo/modules/appfunctions/generated');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Old.kt'), 'legacy');
  const props = { android: { appDescription: 'A & B' }, functions: [
    { name: 'read', description: 'Reads an item', android: { accessLevel: 'SYSTEM' }, parameters: [{ name: 'id', type: 'string', description: 'Item ID' }], returns: { type: 'string', description: 'The item' } },
    { name: 'list', android: { accessLevel: 'SELF' } },
  ] };
  generateAppFunctionsKotlin(root, props);
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['BaseExpoAppFunctionService.kt']);
  const kotlin = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.match(kotlin, /@AppFunctionServiceEntryPoint\(/);
  assert.equal((kotlin.match(/@AppFunctionDeclaration\(/g) || []).length, 2);
  assert.match(kotlin, /@return The result as JSON: The item/);
  assert.match(kotlin, /AppFunctionsModule\.invokeForAppFunction\(/);
  assert.match(kotlin, /ACCESS_LEVEL_SELF, isCompatEnforcementEnabled = true/);
  assert.match(kotlin, /@param id Item ID/);
  assert.match(kotlin, /ACCESS_LEVEL_SYSTEM, isCompatEnforcementEnabled = true/);
  const xmlPath = path.join(root, 'android/app/src/main/res/xml/app_metadata.xml');
  const xml = fs.readFileSync(xmlPath, 'utf8');
  assert.match(xml, /appfn:instructions="A &amp; B"/);
  generateAppFunctionsKotlin(root, props);
  assert.equal(fs.readFileSync(path.join(dir, files[0]), 'utf8'), kotlin);
  assert.equal(fs.readFileSync(xmlPath, 'utf8'), xml);
});

test('invalid access is rejected rather than broadened', (t) => {
  const root = fixture(t);
  assert.throws(() => generateAppFunctionsKotlin(root, { functions: [{ name: 'secret', android: { accessLevel: 'PRIVATE' } }] }), /Invalid .*accessLevel/);
  assert.throws(() => generateAppFunctionsKotlin(root, { functions: [{ name: 'secret' }] }), /Invalid .*accessLevel/);
});

test('Android prebuild validates SDK major versions and upgrades old validation idempotently', async () => {
  const config = withAppFunctionsAndroid({ name: 'Example', slug: 'example' }, { functions: [] });
  const mod = config.mods.android.appBuildGradle;
  const legacy = `apply plugin: "com.android.application"
dependencies {
}
// expo-assistant-functions SDK validation
afterEvaluate {
    def compileApi = android.compileSdkVersion?.toString()?.replaceFirst(/^android-/, '')?.toInteger()
    def targetApi = android.defaultConfig.targetSdkVersion?.apiLevel
    if (compileApi == null || compileApi < 37 || targetApi == null || targetApi < 36) {
        throw new GradleException("expo-assistant-functions requires compileSdk >= 37 and targetSdk >= 36")
    }
}
`;
  const apply = async (contents) => (await mod({
    modRequest: {},
    modResults: { language: 'groovy', contents },
  })).modResults.contents;
  const result = await apply(legacy);
  assert.match(result, /compileSdkVersion\?\.toString\(\).*tokenize\('\.'\)\?\.first\(\)\?\.toInteger\(\)/);
  assert.match(result, /compileApi < 37/);
  assert.match(result, /targetSdkVersion\?\.apiLevel/);
  assert.match(result, /targetApi < 36/);
  assert.equal(await apply(result), result);
});

function platformConfig(props) {
  return withAppFunctions({ name: 'Example', slug: 'example' }, props);
}

async function runDangerous(config, platform, root) {
  const platformProjectRoot = path.join(root, platform);
  fs.mkdirSync(path.join(root, 'android/app/src/main/java'), { recursive: true });
  fs.mkdirSync(platformProjectRoot, { recursive: true });
  return config.mods[platform].dangerous({
    ...config,
    modRequest: { projectRoot: root, platformProjectRoot },
    modResults: {},
  });
}

function xcodeFixture() {
  const project = xcode.project('fixture.pbxproj');
  project.hash = { project: { objects: {
    PBXProject: { PROJECT: { mainGroup: 'ROOT', targets: [{ value: 'APP' }] } },
    PBXNativeTarget: { APP: { productType: '"com.apple.product-type.application"', buildPhases: [{ value: 'SOURCES', comment: 'Sources' }] } },
    PBXGroup: { ROOT: { isa: 'PBXGroup', children: [], sourceTree: '"<group>"' } },
    PBXFileReference: {},
    PBXBuildFile: {},
    PBXSourcesBuildPhase: { SOURCES: { isa: 'PBXSourcesBuildPhase', files: [] }, SOURCES_comment: 'Sources' },
  } } };
  return project;
}

function sourcePaths(project) {
  const objects = project.hash.project.objects;
  return objects.PBXSourcesBuildPhase.SOURCES.files.map(({ value }) => {
    const ref = objects.PBXBuildFile[value].fileRef;
    return objects.PBXFileReference[ref].path.replace(/^"|"$/g, '');
  });
}

async function runXcode(config, root, project) {
  return config.mods.ios.xcodeproj({
    ...config,
    modRequest: { projectRoot: root, platformProjectRoot: path.join(root, 'ios') },
    modResults: project,
  });
}

test('iOS opt-in generates escaped shortcuts, app target membership, and safely regenerates', async (t) => {
  const root = fixture(t);
  const dir = path.join(root, 'ios/AppIntents');
  const generated = path.join(dir, 'ExpoAssistantFunctions.generated.swift');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Mine.swift'), 'user code');
  const project = xcodeFixture();
  const props = { functions: [
    { name: 'openDoor', description: 'Quote " slash \\ newline\n\\(injection)', ios: { phrases: ['Open "door" in {applicationName} \\(injection)'] }, parameters: [{ name: 'door', type: 'string', required: false, description: 'Door "name"' }], returns: { type: 'boolean' } },
    { name: 'androidOnly', android: { accessLevel: 'SYSTEM' } },
  ] };
  await runXcode(platformConfig(props), root, project);
  const swift = fs.readFileSync(generated, 'utf8');
  assert.match(swift, /struct ExpoAssistantIntent_openDoor: AppIntent/);
  assert.doesNotMatch(swift, /ExpoAssistantIntent_androidOnly/);
  assert.ok(swift.includes('Quote \\" slash \\\\ newline\\n\\\\(injection)'));
  assert.ok(swift.includes('Open \\"door\\" in \\(.applicationName) \\\\(injection)'));
  assert.match(swift, /authenticationPolicy: IntentAuthenticationPolicy = \.requiresLocalDeviceAuthentication/);
  assert.match(swift, /ExpoAppIntentsModule\.invoke\(name: Self\.intentName, parameters: parameters\)/);
  assert.match(swift, /if let value = self\.door/);
  assert.match(swift, /ReturnsValue<Bool>/);
  assert.deepEqual(sourcePaths(project), ['AppIntents/ExpoAssistantFunctions.generated.swift']);
  await runXcode(platformConfig(props), root, project);
  assert.equal(fs.readFileSync(generated, 'utf8'), swift);
  assert.equal(sourcePaths(project).length, 1);
  await runXcode(platformConfig({ functions: [] }), root, project);
  assert.equal(fs.existsSync(generated), false);
  assert.equal(sourcePaths(project).length, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'Mine.swift'), 'utf8'), 'user code');
});

test('iOS generates strict string array returns without changing scalar returns', async (t) => {
  const root = fixture(t);
  const ios = { phrases: ['Read {applicationName}'] };
  const props = { functions: [
    { name: 'readNames', ios, returns: { type: 'string[]' } },
    { name: 'readName', ios, returns: { type: 'string' } },
  ] };
  await runXcode(platformConfig(props), root, xcodeFixture());
  const swift = fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8');
  assert.match(swift, /ReturnsValue<\[String\]>/);
  assert.match(swift, /guard let value = rawResult\["value"\] as\? \[String\] else \{\s+throw NSError/);
  assert.match(swift, /ReturnsValue<String>/);
  assert.match(swift, /guard let value = rawResult\["value"\] as\? String else \{\s+throw NSError/);
  await runDangerous(platformConfig(props), 'ios', root);
  const types = fs.readFileSync(path.join(root, 'node_modules/expo-assistant-functions/build/expo-assistant-functions.d.ts'), 'utf8');
  assert.match(types, /readNames: \{ params: Record<string, never>; result: string\[\] \}/);
  assert.match(types, /readName: \{ params: Record<string, never>; result: unknown \}/);
  assert.throws(() => platformConfig({ functions: [
    { name: 'invalid', ios, parameters: [{ name: 'names', type: 'string[]' }] },
  ] }), /unsupported iOS type "string\[\]"/);
});

test('iOS shortcuts use per-function icons, default to app, and escape Swift strings', async (t) => {
  const root = fixture(t);
  const props = { functions: [
    { name: 'custom', ios: { phrases: ['Open {applicationName}'], systemImageName: 'door.left.hand.open' } },
    { name: 'defaultIcon', ios: { phrases: ['Open {applicationName}'] } },
    { name: 'escaped', ios: { phrases: ['Open {applicationName}'], systemImageName: ' icon"\\(value)\n\t\u0001 ' } },
  ] };
  await runXcode(platformConfig(props), root, xcodeFixture());
  const swift = fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8');
  assert.match(swift, /shortTitle: "custom",\s+systemImageName: "door\.left\.hand\.open"/);
  assert.match(swift, /shortTitle: "defaultIcon",\s+systemImageName: "app"/);
  assert.ok(swift.includes('shortTitle: "escaped",\n            systemImageName: " icon\\"\\\\(value)\\n\\t\\u{1} "'));
});

test('iOS rejects non-string and blank shortcut icons', () => {
  for (const systemImageName of [null, 0, false, {}, [], '', ' \t\n']) {
    assert.throws(
      () => platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'], systemImageName } }] }),
      /iOS function "read": ios\.systemImageName must be a nonempty string/
    );
  }
});

test('iOS foreground and display names are per function without changing identifiers or defaults', async (t) => {
  const root = fixture(t);
  const props = { functions: [
    { name: 'openDoor', ios: { phrases: ['Open {applicationName}'], openAppWhenRun: true, title: 'Open "door" \\(value)\n\t\u0001', shortTitle: 'Go "now" \\(value)\n\t\u0002', systemImageName: 'door.open' } },
    { name: 'defaultAction', ios: { phrases: ['Run {applicationName}'] } },
    { name: 'backgroundAction', ios: { phrases: ['Run {applicationName}'], openAppWhenRun: false, title: 'Background', shortTitle: 'Run' } },
  ] };
  await runXcode(platformConfig(props), root, xcodeFixture());
  const swift = fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8');
  const foreground = swift.split('struct ExpoAssistantIntent_openDoor: AppIntent {')[1].split('\n}')[0];
  const defaultIntent = swift.split('struct ExpoAssistantIntent_defaultAction: AppIntent {')[1].split('\n}')[0];
  const background = swift.split('struct ExpoAssistantIntent_backgroundAction: AppIntent {')[1].split('\n}')[0];
  assert.ok(foreground.includes('static let intentName = "openDoor"'));
  assert.ok(foreground.includes('static let openAppWhenRun = true'));
  assert.ok(foreground.includes('static let title: LocalizedStringResource = "Open \\"door\\" \\\\(value)\\n\\t\\u{1}"'));
  assert.ok(defaultIntent.includes('static let intentName = "defaultAction"'));
  assert.ok(defaultIntent.includes('static let title: LocalizedStringResource = "Default Action"'));
  assert.doesNotMatch(defaultIntent, /openAppWhenRun/);
  assert.doesNotMatch(background, /openAppWhenRun/);
  assert.ok(background.includes('static let title: LocalizedStringResource = "Background"'));
  assert.ok(swift.includes('intent: ExpoAssistantIntent_openDoor(),'));
  assert.ok(swift.includes('shortTitle: "Go \\"now\\" \\\\(value)\\n\\t\\u{2}",\n            systemImageName: "door.open"'));
  assert.match(swift, /shortTitle: "defaultAction",\s+systemImageName: "app"/);
  assert.match(swift, /shortTitle: "Run",\s+systemImageName: "app"/);
});

test('iOS rejects invalid foreground and display name options', () => {
  for (const key of ['title', 'shortTitle']) {
    for (const value of [null, 0, false, {}, [], '', ' \t\n']) {
      assert.throws(
        () => platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'], [key]: value } }] }),
        new RegExp(`iOS function "read": ios\\.${key} must be a nonempty string`)
      );
    }
  }
  for (const openAppWhenRun of [null, 0, 1, 'true', {}, []]) {
    assert.throws(
      () => platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'], openAppWhenRun } }] }),
      /iOS function "read": ios\.openAppWhenRun must be a boolean/
    );
  }
});

test('iOS removes a stale owned target entry when its generated file was deleted', async (t) => {
  const root = fixture(t);
  const project = xcodeFixture();
  const file = path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift');
  const config = platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'], authenticationPolicy: 'alwaysAllowed' } }] });
  await runXcode(config, root, project);
  assert.match(fs.readFileSync(file, 'utf8'), /authenticationPolicy: IntentAuthenticationPolicy = \.alwaysAllowed/);
  fs.unlinkSync(file);
  await runXcode(platformConfig({ functions: [] }), root, project);
  assert.equal(sourcePaths(project).length, 0);
});

test('iOS repairs app Sources membership for an existing file reference', async (t) => {
  const root = fixture(t);
  const project = xcodeFixture();
  project.addFile('AppIntents/ExpoAssistantFunctions.generated.swift', 'ROOT');
  const props = { functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'] } }] };
  await runXcode(platformConfig(props), root, project);
  await runXcode(platformConfig(props), root, project);
  assert.deepEqual(sourcePaths(project), ['AppIntents/ExpoAssistantFunctions.generated.swift']);
});

test('iOS cleanup preserves unrelated same-basename source entries', async (t) => {
  const root = fixture(t);
  const project = xcodeFixture();
  const other = 'Other/ExpoAssistantFunctions.generated.swift';
  project.addSourceFile(other, { target: 'APP' }, 'ROOT');
  await runXcode(platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'] } }] }), root, project);
  await runXcode(platformConfig({ functions: [] }), root, project);
  assert.deepEqual(sourcePaths(project), [other]);
  assert.ok(project.hasFile(other));
});

test('iOS refuses to replace edited legacy files or leave stale legacy Sources entries', async (t) => {
  const root = fixture(t);
  const project = xcodeFixture();
  const dir = path.join(root, 'ios/AppIntents');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'read.swift');
  fs.writeFileSync(old, 'hand-edited legacy code');
  const props = { functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'] } }] };
  await assert.rejects(() => runXcode(platformConfig(props), root, project), /manual review.*read\.swift/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'hand-edited legacy code');
  fs.unlinkSync(old);
  project.addSourceFile('AppIntents/read.swift', { target: 'APP' }, 'ROOT');
  await assert.rejects(() => runXcode(platformConfig(props), root, project), /stale Sources entries.*read\.swift/);
  assert.deepEqual(sourcePaths(project), ['AppIntents/read.swift']);
});

test('iOS detects identifiable legacy files even after the function was removed', async (t) => {
  const root = fixture(t);
  const dir = path.join(root, 'ios/AppIntents');
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'old.swift');
  fs.writeFileSync(old, 'ExpoAppIntents.anyToDictionary(parent:self)');
  await assert.rejects(() => runXcode(platformConfig({ functions: [] }), root, xcodeFixture()), /manual review.*old\.swift/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'ExpoAppIntents.anyToDictionary(parent:self)');
});

test('iOS preserves unrelated handwritten AppIntents sources and missing references', async (t) => {
  const root = fixture(t);
  const project = xcodeFixture();
  const dir = path.join(root, 'ios/AppIntents');
  fs.mkdirSync(dir, { recursive: true });
  const handwritten = path.join(dir, 'Mine.swift');
  fs.writeFileSync(handwritten, 'handwritten Swift');
  project.addSourceFile('AppIntents/Mine.swift', { target: 'APP' }, 'ROOT');
  project.addSourceFile('AppIntents/Missing.swift', { target: 'APP' }, 'ROOT');
  const props = { functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'] } }] };
  await runXcode(platformConfig(props), root, project);
  await runXcode(platformConfig({ functions: [] }), root, project);
  assert.equal(fs.readFileSync(handwritten, 'utf8'), 'handwritten Swift');
  assert.deepEqual(sourcePaths(project), ['AppIntents/Mine.swift', 'AppIntents/Missing.swift']);
});

test('iOS permits ordinary identifiers that shadow JavaScript properties or Swift locals', async (t) => {
  const root = fixture(t);
  const props = { functions: [{ name: 'toString', ios: { phrases: ['Run {applicationName}'] }, parameters: [
    { name: 'parameters', type: 'string' }, { name: 'rawResult', type: 'string' }, { name: 'constructor', type: 'string' },
  ] }] };
  await runXcode(platformConfig(props), root, xcodeFixture());
  const swift = fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8');
  assert.match(swift, /parameters\["parameters"\] = self\.parameters/);
  assert.match(swift, /parameters\["rawResult"\] = self\.rawResult/);
});

test('Expo 58 opts into headless host startup while older SDKs remain compatible', async (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'node_modules/expo/package.json'), '{"name":"expo","version":"58.0.22"}');
  const config = platformConfig({ functions: [
    { name: 'read', ios: { phrases: ['Read {applicationName}'] } },
    { name: 'list', ios: { phrases: ['List {applicationName}'] } },
  ] });
  await runXcode(config, root, xcodeFixture());
  const swift = fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8');
  assert.match(swift, /import Expo/);
  assert.equal((swift.match(/^internal import Expo$/gm) || []).length, 1);
  assert.equal((swift.match(/^internal import ExpoAppIntents$/gm) || []).length, 1);
  assert.equal((swift.match(/^import AppIntents$/gm) || []).length, 1);
  assert.match(swift, /initializeReactHost\(/);
  assert.equal((swift.match(/private enum ExpoAssistantIntentRuntime/g) || []).length, 1);
  assert.match(swift, /startHost:/);
  assert.doesNotMatch(swift, /static var started/);
});

test('iOS never overwrites a user file at the generated path', async (t) => {
  const root = fixture(t);
  const file = path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'user code');
  await assert.rejects(() => runXcode(platformConfig({ functions: [{ name: 'read', ios: { phrases: ['Read {applicationName}'] } }] }), root, xcodeFixture()), /Refusing to overwrite user file/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'user code');
});

test('iOS rejects unsafe or unrepresentable shortcut definitions', () => {
  for (const fn of [
    { name: 'read', ios: {} },
    { name: 'read', ios: { phrases: ['Read'] } },
    { name: 'read', ios: { phrases: ['Read {applicationName}'], authenticationPolicy: 'unknown' } },
    { name: '../read', ios: { phrases: ['Read {applicationName}'] } },
    { name: 'read', ios: { phrases: ['Read {applicationName}'] }, parameters: [{ name: 'thing', type: 'object' }] },
    { name: 'read', ios: { phrases: ['Read {applicationName}'] }, returns: { type: 'object' } },
  ]) {
    assert.throws(() => platformConfig({ functions: [fn] }), /iOS function/);
  }
  assert.throws(() => platformConfig({ functions: Array.from({ length: 11 }, (_, i) => ({ name: `read${i}`, ios: { phrases: ['Read {applicationName}'] } })) }), /at most 10/);
});

test('iOS-only prebuild needs no Android access and generates public types', async (t) => {
  const root = fixture(t);
  const config = platformConfig({ functions: [{ name: 'read', parameters: [{ name: 'id', type: 'string' }] }] });
  await runDangerous(config, 'ios', root);
  assert.equal(fs.existsSync(path.join(root, 'ios/AppIntents')), false);
  const types = fs.readFileSync(path.join(root, 'node_modules/expo-assistant-functions/build/expo-assistant-functions.d.ts'), 'utf8');
  assert.match(types, /id: string/);
  assert.match(types, /read: \{ params: ReadParams/);
});

test('Android mod rejects missing, invalid, and legacy access without broadening', async (t) => {
  const root = fixture(t);
  for (const fn of [
    { name: 'read' },
    { name: 'read', android: { accessLevel: 'PRIVATE' } },
  ]) {
    const config = platformConfig({ functions: [fn] });
    await assert.rejects(() => runDangerous(config, 'android', root), /android\.accessLevel/);
  }
  const config = platformConfig({ functions: [{ name: 'read', accessLevel: 'SYSTEM', android: { accessLevel: 'SELF' } }] });
  await assert.rejects(() => runDangerous(config, 'android', root), /move .*accessLevel/);
});

test('Android rejects flat Android options with migration guidance', async (t) => {
  const root = fixture(t);
  for (const key of ['appDescription', 'appfunctionsVersion', 'category', 'coldStartTimeoutMs', 'headlessTaskTimeoutMs', 'invokeTimeoutMs', 'kspVersion', 'prewarmHeadlessOnLaunch']) {
    const config = platformConfig({ functions: [], [key]: 'legacy' });
    await assert.rejects(() => runDangerous(config, 'android', root), new RegExp(key));
  }
  const invalidVersion = platformConfig({ functions: [], android: { appfunctionsVersion: '0.9.0' } });
  await assert.rejects(() => runDangerous(invalidVersion, 'android', root), /android\.appfunctionsVersion/);
});

test('mixed prebuild honors nested Android settings and generates both platforms', async (t) => {
  const root = fixture(t);
  const mainApplication = path.join(root, 'android/app/src/main/java/com/example/app/MainApplication.kt');
  fs.mkdirSync(path.dirname(mainApplication), { recursive: true });
  fs.writeFileSync(mainApplication, 'package com.example.app\nclass MainApplication {\n  fun onCreate() {\n    loadReactNative(this)\n  }\n}\n');
  const props = {
    android: { appDescription: 'Assistant instructions', appfunctionsVersion: '1.0.0', kspVersion: '2.2.10-2.0.2', coldStartTimeoutMs: 123, invokeTimeoutMs: 456, headlessTaskTimeoutMs: 789, prewarmHeadlessOnLaunch: false },
    functions: [{ name: 'read', android: { accessLevel: 'ANDROID_TRUSTED' }, ios: { phrases: ['Read with {applicationName}'] } }],
  };
  const config = platformConfig(props);
  config.android = { package: 'com.example.app' };
  await runDangerous(config, 'ios', root);
  const project = xcodeFixture();
  await runXcode(config, root, project);
  await runDangerous(config, 'android', root);
  const kotlin = fs.readFileSync(path.join(root, 'android/app/src/main/java/expo/modules/appfunctions/generated/BaseExpoAppFunctionService.kt'), 'utf8');
  assert.match(kotlin, /ACCESS_LEVEL_ANDROID_TRUSTED/);
  assert.match(fs.readFileSync(path.join(root, 'android/app/src/main/res/xml/app_metadata.xml'), 'utf8'), /Assistant instructions/);
  assert.doesNotMatch(fs.readFileSync(mainApplication, 'utf8'), /AppFunctionHeadlessService\.start/);
  assert.match(fs.readFileSync(path.join(root, 'ios/AppIntents/ExpoAssistantFunctions.generated.swift'), 'utf8'), /struct ExpoAssistantIntent_read/);
  const manifest = { manifest: { application: [{ $: { 'android:name': '.MainApplication' } }] } };
  const result = await config.mods.android.manifest({ modRequest: {}, modResults: manifest });
  const metadata = result.modResults.manifest.application[0]['meta-data'];
  for (const value of ['123', '456', '789']) assert.ok(metadata.some((item) => item.$['android:value'] === value));
  const gradle = await config.mods.android.projectBuildGradle({ modRequest: {}, modResults: { language: 'groovy', contents: 'buildscript {\n dependencies {\n }\n}' } });
  assert.match(gradle.modResults.contents, /symbol-processing-gradle-plugin:2\.2\.10-2\.0\.2/);
});
