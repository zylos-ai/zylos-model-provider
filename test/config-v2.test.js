import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { convertLegacyConfig, createConfigLoader } from '../src/lib/config.js';
import { createProvider } from '../src/provider.js';
import { bind, endpoint, errorResponse, infer, input, profile, success, upstream } from './helpers/http.js';

const budget = { timeout: 7000 };

function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'provider-v2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function discovery(url) {
  const response = await fetch(`${url}/v1/info`);
  assert.equal(response.status, 200);
  return (await response.json()).infer.profiles;
}

test('routes qualified names by the first slash and publishes only enabled models', budget, async t => {
  const first = await upstream(t);
  const second = await upstream(t);
  const file = join(temporaryRoot(t), 'config.json');
  const id = 'upstream/model';
  writeFileSync(file, JSON.stringify({ version: 2, endpoints: [
    endpoint(first.url, { id: 'one', api_key: 'first-fake-key', models: {
      [id]: { enabled: true, vision: true }, annotated: { vision: true }, disabled: { enabled: false },
    } }),
    endpoint(second.url, { id: 'two', api_key: 'second-fake-key', models: { [id]: { enabled: true } } }),
  ] }));
  const url = await bind(t, createProvider(createConfigLoader(file)));
  assert.deepEqual(await discovery(url), [{ name: 'one/upstream/model', vision: true }, { name: 'two/upstream/model', vision: false }]);
  for (const name of ['one/annotated', 'one/disabled', 'upstream/model']) {
    await errorResponse(await infer(url, { ...input, profile: name }), 404, 'profile_not_found', false);
  }
  for (const name of ['one/upstream/model', 'two/upstream/model']) {
    const response = await infer(url, { ...input, profile: name });
    assert.equal(response.status, 200);
    await response.json();
  }
  for (const [target, key] of [[first, 'first-fake-key'], [second, 'second-fake-key']]) {
    assert.equal(target.calls.length, 1);
    assert.equal(target.calls[0].body.model, id);
    assert.equal(target.calls[0].headers.authorization, `Bearer ${key}`);
  }
});

test('reloads replacements of the same size and mtime, and retains the last valid snapshot on failures', budget, async t => {
  const target = await upstream(t);
  const root = temporaryRoot(t);
  const folder = join(root, 'data');
  mkdirSync(folder);
  const file = join(folder, 'config.json');
  const timestamp = 1_700_000_000;
  const replace = raw => {
    const replacement = join(root, 'replacement');
    writeFileSync(replacement, raw);
    utimesSync(replacement, timestamp, timestamp);
    renameSync(replacement, file);
  };
  const config = { version: 2, endpoints: [endpoint(target.url, { api_key: 'old-fake-key' })] };
  replace(JSON.stringify(config));
  const initial = statSync(file, { bigint: true });
  const warnings = [];
  const url = await bind(t, createProvider(createConfigLoader(file, message => warnings.push(message))));
  const registered = [{ name: 'test/configured-model', vision: true }];
  assert.deepEqual(await discovery(url), registered);
  config.endpoints[0].api_key = 'new-fake-key';
  replace(JSON.stringify(config));
  const updated = statSync(file, { bigint: true });
  assert.equal(initial.size, updated.size);
  assert.equal(initial.mtimeNs, updated.mtimeNs);
  assert.notEqual(initial.ino, updated.ino);
  const response = await infer(url);
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(target.calls[0].headers.authorization, 'Bearer new-fake-key');

  for (const raw of ['{', '{"version":2,"endpoints":{}}']) {
    replace(raw);
    assert.deepEqual(await discovery(url), registered);
  }
  renameSync(folder, join(root, 'moved'));
  writeFileSync(folder, '');
  assert.deepEqual(await discovery(url), registered);
  assert.equal(warnings.length, 3);
  unlinkSync(folder);
  renameSync(join(root, 'moved'), folder);

  replace(JSON.stringify({ ...config, enabled: false }));
  assert.deepEqual(await discovery(url), []);
  await errorResponse(await infer(url), 404, 'profile_not_found', false);
  config.endpoints[0].models.other = { enabled: true };
  config.endpoints[0].models['configured-model'].enabled = false;
  replace(JSON.stringify(config));
  assert.deepEqual(await discovery(url), [{ name: 'test/other', vision: false }]);
  await errorResponse(await infer(url), 404, 'profile_not_found', false);
  config.endpoints[0].models.other.enabled = false;
  replace(JSON.stringify(config));
  await errorResponse(await infer(url, { ...input, profile: 'test/other' }), 404, 'profile_not_found', false);
  replace(JSON.stringify({ version: 2, endpoints: [endpoint(target.url)] }));
  assert.deepEqual(await discovery(url), registered);
  unlinkSync(file);
  assert.deepEqual(await discovery(url), []);
  await errorResponse(await infer(url), 404, 'profile_not_found', false);
  assert.equal(target.calls.length, 1);
});

test('keeps the request snapshot when configuration changes before the body finishes', budget, async t => {
  const target = await upstream(t);
  const file = join(temporaryRoot(t), 'config.json');
  const configure = api_key => writeFileSync(file, JSON.stringify({
    version: 2, endpoints: [endpoint(target.url, { api_key })],
  }));
  configure('old-fake-key');
  const loadConfig = createConfigLoader(file);
  const started = Promise.withResolvers();
  const url = await bind(t, createProvider(() => {
    const snapshot = loadConfig();
    started.resolve();
    return snapshot;
  }));
  const body = new TransformStream();
  const response = infer(url, input, { body: body.readable, duplex: 'half' });
  const writer = body.writable.getWriter();
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  await writer.write(bytes.subarray(0, 1));
  await started.promise;
  configure('replacement-fake-key');
  await writer.write(bytes.subarray(1));
  await writer.close();
  const old = await response;
  assert.equal(old.status, 200);
  assert.deepEqual(await old.json(), {
    ok: true, text: success.choices[0].message.content, backend: success.model,
    usage: { input_tokens: 4, output_tokens: 2 },
  });
  const next = await infer(url);
  assert.equal(next.status, 200);
  await next.json();
  assert.deepEqual(target.calls.map(call => call.headers.authorization), ['Bearer old-fake-key', 'Bearer replacement-fake-key']);
});

test('converts only valid legacy profiles while preserving names, capabilities and grouping deterministically', () => {
  const base = 'https://abcdefghijklmnopqrstuvwxyzaaaa.example';
  const nearby = 'https://abcdefghijklmnopqrstuvwxyzaaab.example';
  const repeated = '模型 with space';
  const legacy = { enabled: false, profiles: [
    profile(base, { name: 'first', model: repeated, json_mode: true, max_tokens_param: 'max_completion_tokens' }),
    profile(base, { name: 'second', model: '__proto__', vision: false }),
    profile(base, { name: 'conflict', model: repeated, vision: false }),
    profile(base, { name: 'same-again', model: repeated, vision: false }),
    profile(nearby, { name: 'long-host' }),
    profile(base, { name: 'other-key', api_key: 'alternate-fake-key' }),
    profile(base, { name: 'first', model: 'duplicate' }),
    profile(base, { name: 'bad-vision', vision: 1 }),
  ] };
  const stem = 'abcdefghijklmnopqrstuvwxyzaaa';
  const converted = convertLegacyConfig(legacy);
  assert.deepEqual(convertLegacyConfig(legacy), converted);
  assert.equal(converted.config.enabled, false);
  assert.deepEqual(converted.config.endpoints.map(endpoint => endpoint.id), [stem, `${stem}-2`, `${stem}-3`, `${stem}-4`]);
  assert.deepEqual(converted.names, [
    { from: 'first', to: `${stem}/${repeated}` },
    { from: 'second', to: `${stem}/__proto__` },
    { from: 'conflict', to: `${stem}-2/${repeated}` },
    { from: 'same-again', to: `${stem}-2/${repeated}` },
    { from: 'long-host', to: `${stem}-3/configured-model` },
    { from: 'other-key', to: `${stem}-4/configured-model` },
  ]);
  assert.deepEqual(converted.config.endpoints[0].models[repeated], {
    enabled: true, vision: true, json_mode: true, max_tokens_param: 'max_completion_tokens',
  });
  assert.deepEqual(converted.config.endpoints[1].models[repeated], {
    enabled: true, vision: false, json_mode: false, max_tokens_param: 'max_tokens',
  });
  assert.deepEqual(converted.conflicts, [{ name: 'conflict', endpoint: `${stem}-2` }]);
  assert.match(converted.skipped.join('\n'), /Profile 7: Duplicate profile name\nProfile 8: Profile vision must be boolean/);
});

test('backs up the exact legacy bytes once and avoids rewriting on backup failure or v2 input', budget, async t => {
  const root = temporaryRoot(t);
  const folder = join(root, 'components/model-provider');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'config.json');
  const backup = join(folder, 'config.v1.bak.json');
  const original = JSON.stringify({ profiles: [profile('http://127.0.0.1')] }, null, 1) + '\n';
  writeFileSync(file, original);
  const url = await bind(t, createProvider(createConfigLoader(file)));
  const names = await discovery(url);
  assert.deepEqual(names, [{ name: '127-0-0-1/configured-model', vision: true }]);
  const migrate = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { migrateConfigFile } from "./src/lib/config.js"; migrateConfigFile();'],
  { env: { ...process.env, ZYLOS_DIR: root }, encoding: 'utf8', timeout: 2000 });

  mkdirSync(backup);
  assert.equal(migrate().status, 1);
  assert.equal(readFileSync(file, 'utf8'), original);
  rmSync(backup, { recursive: true });
  const saved = migrate();
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(readFileSync(backup, 'utf8'), original);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await discovery(url), names);
  const savedFile = statSync(file, { bigint: true });
  assert.equal(migrate().status, 0);
  assert.equal(statSync(file, { bigint: true }).ino, savedFile.ino);
  writeFileSync(file, JSON.stringify({ profiles: [profile('http://127.0.0.1', { model: 'different' })] }));
  assert.equal(migrate().status, 0);
  assert.equal(readFileSync(backup, 'utf8'), original);
  assert.deepEqual(await discovery(url), [{ name: '127-0-0-1/different', vision: true }]);
});
