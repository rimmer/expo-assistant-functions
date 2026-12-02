// Run after npm run build: node --test plugin/src/android-string-array.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateServiceFile } = require('../build/generate-app-functions-kotlin');

test('Android exposes string array results as native lists without changing scalar returns', () => {
  const source = generateServiceFile([
    { name: 'listNames', android: { accessLevel: 'SELF' }, returns: { type: 'string[]', description: 'Names' } },
    { name: 'listOther', android: { accessLevel: 'SELF' }, returns: { type: 'string[]' } },
    { name: 'readName', android: { accessLevel: 'SYSTEM' }, returns: { type: 'string', description: 'Name' } },
    { name: 'defaultResult', android: { accessLevel: 'SELF' } },
  ]);
  assert.match(source, /@return Names[\s\S]*?suspend fun listNames\(\s*\): List<String> = AppFunctionsModule\.invokeForStringArrayAppFunction\(/);
  assert.match(source, /@return The result as a list of strings\.[\s\S]*?suspend fun listOther\(\s*\): List<String> = AppFunctionsModule\.invokeForStringArrayAppFunction\(/);
  assert.match(source, /@return The result as JSON: Name[\s\S]*?suspend fun readName\(\s*\): String = AppFunctionsModule\.invokeForAppFunction\(/);
  assert.match(source, /suspend fun defaultResult\(\s*\): String = AppFunctionsModule\.invokeForAppFunction\(/);
});
