// Run after npm run build: node --test plugin/src/generator.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

test('iOS-only prebuild needs no Android access and generates public types', async (t) => {
  const root = fixture(t);
  const config = platformConfig({ functions: [{ name: 'read', parameters: [{ name: 'id', type: 'string' }] }] });
  await runDangerous(config, 'ios', root);
  assert.match(fs.readFileSync(path.join(root, 'ios/AppIntents/read.swift'), 'utf8'), /struct read/);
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
    functions: [{ name: 'read', android: { accessLevel: 'ANDROID_TRUSTED' } }],
  };
  const config = platformConfig(props);
  config.android = { package: 'com.example.app' };
  await runDangerous(config, 'ios', root);
  await runDangerous(config, 'android', root);
  const kotlin = fs.readFileSync(path.join(root, 'android/app/src/main/java/expo/modules/appfunctions/generated/BaseExpoAppFunctionService.kt'), 'utf8');
  assert.match(kotlin, /ACCESS_LEVEL_ANDROID_TRUSTED/);
  assert.match(fs.readFileSync(path.join(root, 'android/app/src/main/res/xml/app_metadata.xml'), 'utf8'), /Assistant instructions/);
  assert.doesNotMatch(fs.readFileSync(mainApplication, 'utf8'), /AppFunctionHeadlessService\.start/);
  assert.ok(fs.existsSync(path.join(root, 'ios/AppIntents/read.swift')));
  const manifest = { manifest: { application: [{ $: { 'android:name': '.MainApplication' } }] } };
  const result = await config.mods.android.manifest({ modRequest: {}, modResults: manifest });
  const metadata = result.modResults.manifest.application[0]['meta-data'];
  for (const value of ['123', '456', '789']) assert.ok(metadata.some((item) => item.$['android:value'] === value));
  const gradle = await config.mods.android.projectBuildGradle({ modRequest: {}, modResults: { language: 'groovy', contents: 'buildscript {\n dependencies {\n }\n}' } });
  assert.match(gradle.modResults.contents, /symbol-processing-gradle-plugin:2\.2\.10-2\.0\.2/);
});
