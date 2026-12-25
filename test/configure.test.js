// Covers configuration changes through the actual configure hook and
// startup/discovery behavior. Run for config, hook or startup changes.
// Child processes use an isolated HOME and ZYLOS_DIR and cannot bind a
// provider port in the entrypoint cases. No PM2, Core or external service runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createProvider } from '../src/provider.js';
import { collectProfiles, convertLegacyConfig, validateConfig } from '../src/lib/config.js';
import { bind, errorResponse, fakeKey, infer, profile } from './helpers/http.js';

const hook = fileURLToPath(new URL('../hooks/configure.js', import.meta.url));
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
const observer = fileURLToPath(new URL('./fixtures/observe-config-open.js', import.meta.url));
const rejectListen = fileURLToPath(new URL('./fixtures/reject-listen.js', import.meta.url));
const importEntry = fileURLToPath(new URL('./fixtures/import-entry.js', import.meta.url));

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'provider-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, 'components/model-provider');
  return { dir, file: join(dir, 'config.json'), env: { HOME: root, ZYLOS_DIR: root, TZ: 'Asia/Singapore' } };
}

function run(env, args, input) {
  return spawnSync(process.execPath, args, { env, input, encoding: 'utf8', timeout: 2500 });
}

function values(name, extra = {}) {
  return {
    MODEL_PROVIDER_PROFILE: name,
    MODEL_PROVIDER_BASE_URL: 'http://127.0.0.1:12345/v1/',
    MODEL_PROVIDER_MODEL: 'configured-model',
    MODEL_PROVIDER_VISION: 'true',
    ...extra,
  };
}

test('publishes only valid profiles and serves an empty discovery when none are valid', { timeout: 7000 }, async t => {
  const invalid = [
    profile('http://192.0.2.10', { name: 'unsafe' }),
    profile('http://127.0.0.1', { name: 'json', json_mode: 'true' }),
    profile('http://127.0.0.1', { name: 'tokens', max_tokens_param: 'other' }),
    profile('http://127.0.0.1', { name: '' }),
    profile('http://127.0.0.1', { name: 'with query', base_url: 'http://localhost/v1?' }),
    profile('http://127.0.0.1', { name: 'with credentials', base_url: 'http://user:pass@localhost/v1' }),
  ];
  const localhost = profile('http://127.0.0.1');
  const url = await bind(t, createProvider(() => validateConfig(convertLegacyConfig({ profiles: [localhost, ...invalid] }).config)));
  const response = await fetch(`${url}/v1/info`);
  assert.deepEqual((await response.json()).infer.profiles, [
    { name: '127-0-0-1/configured-model', vision: true },
  ]);
  const empty = await bind(t, createProvider(() => validateConfig(convertLegacyConfig({ profiles: invalid }).config)));
  const info = await fetch(`${empty}/v1/info`);
  assert.deepEqual((await info.json()).infer.profiles, []);
  await errorResponse(await infer(empty), 404, 'profile_not_found', false);
});

test('a disabled provider exits successfully without listening', { timeout: 7000 }, t => {
  const { env, file } = sandbox(t);
  const configured = run(env, [hook], JSON.stringify(values('test')));
  assert.equal(configured.status, 0, configured.stderr);
  writeFileSync(file, JSON.stringify({ enabled: false, profiles: [profile('http://127.0.0.1')] }));
  const stopped = run(env, ['--import', rejectListen, entry]);
  assert.equal(stopped.status, 0, stopped.stderr || stopped.error?.message);
});

test('an enabled provider starts when the entrypoint is imported', { timeout: 7000 }, t => {
  const { env } = sandbox(t);
  const configured = run(env, [hook], JSON.stringify(values('test')));
  assert.equal(configured.status, 0, configured.stderr);
  const started = run(env, ['--import', rejectListen, importEntry, entry]);
  assert.equal(started.status, 1, started.stderr || started.error?.message);
  assert.match(started.stderr, /The provider attempted to listen/);
});

test('configure saves private files, preserves other profiles and retains optional values on update', { timeout: 7000 }, t => {
  const { env, file, dir } = sandbox(t);
  const config = () => JSON.parse(readFileSync(file));
  const configure = object => {
    const child = run(env, ['--import', observer, hook], JSON.stringify(object));
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.match(child.stdout, /Temporary configuration mode: 600/);
    assert.ok(!child.stdout.includes(fakeKey));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  };

  configure(values('keyed', { MODEL_PROVIDER_API_KEY: fakeKey }));
  assert.equal(config().profiles[0].api_key, fakeKey);
  assert.equal(config().profiles[0].base_url, 'http://127.0.0.1:12345/v1');
  chmodSync(dir, 0o755);
  configure(values('no-field'));
  configure(values('empty', { MODEL_PROVIDER_API_KEY: '' }));
  const existing = config();
  for (const clean of existing.profiles.slice(1)) assert.equal(Object.hasOwn(clean, 'api_key'), false);

  existing.profiles[0].json_mode = true;
  existing.profiles[0].max_tokens_param = 'max_completion_tokens';
  writeFileSync(file, JSON.stringify(existing));
  configure(values('keyed', { MODEL_PROVIDER_MODEL: 'new-model' }));
  configure(values('keyed', { MODEL_PROVIDER_MODEL: 'latest-model', MODEL_PROVIDER_API_KEY: '' }));
  const updated = config().profiles;
  assert.equal(updated[0].api_key, fakeKey);
  assert.equal(updated[0].model, 'latest-model');
  assert.equal(updated[0].json_mode, true);
  assert.equal(updated[0].max_tokens_param, 'max_completion_tokens');
  assert.deepEqual(updated.slice(1), existing.profiles.slice(1));

  const before = readFileSync(file);
  const rejected = run(env, [hook], JSON.stringify(values('keyed', { MODEL_PROVIDER_BASE_URL: 'http://192.0.2.1/v1' })));
  assert.equal(rejected.status, 1);
  assert.ok(!rejected.stderr.includes(fakeKey));
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('empty configure input leaves the config untouched and restricts the directory', { timeout: 7000 }, t => {
  const { env, file, dir } = sandbox(t);
  const fresh = run(env, [hook], '{}');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(statSync(dir).mode & 0o777, 0o700);

  const configured = run(env, [hook], JSON.stringify(values('keyed', { MODEL_PROVIDER_API_KEY: fakeKey })));
  assert.equal(configured.status, 0, configured.stderr);
  const before = readFileSync(file);
  chmodSync(dir, 0o755);
  const existing = run(env, [hook], '{}');
  assert.equal(existing.status, 0, existing.stderr);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('keeps the first duplicate profile and reports the later duplicate', { timeout: 7000 }, async t => {
  const config = { profiles: [
    profile('http://127.0.0.1', { model: 'first', vision: true }),
    profile('http://127.0.0.1', { model: 'second', vision: false }),
  ] };
  const warnings = [];
  const profiles = collectProfiles(config, message => warnings.push(message));
  assert.equal(profiles.size, 1);
  assert.equal(profiles.get('test').model, 'first');
  assert.equal(warnings.length, 1);

  const url = await bind(t, createProvider(() => validateConfig(convertLegacyConfig(config).config)));
  const response = await fetch(`${url}/v1/info`);
  assert.deepEqual((await response.json()).infer.profiles, [{ name: '127-0-0-1/first', vision: true }]);
});

test('rejects profiles with spaces or non-ASCII characters in API keys', { timeout: 7000 }, async t => {
  const profiles = [
    profile('http://127.0.0.1', { name: 'space', api_key: 'sk a' }),
    profile('http://127.0.0.1', { name: 'non-ascii', api_key: 'sk-é' }),
  ];
  const url = await bind(t, createProvider(() => validateConfig(convertLegacyConfig({ profiles }).config)));
  const response = await fetch(`${url}/v1/info`);
  assert.deepEqual((await response.json()).infer.profiles, []);
});

test('rejects an update when another profile makes the full configuration invalid', { timeout: 7000 }, t => {
  const { env, file, dir } = sandbox(t);
  const configured = run(env, [hook], JSON.stringify(values('keyed')));
  assert.equal(configured.status, 0, configured.stderr);
  const config = JSON.parse(readFileSync(file));
  config.profiles.push(profile('http://127.0.0.1', { name: 'other', vision: 'invalid' }));
  writeFileSync(file, JSON.stringify(config));
  const before = readFileSync(file);
  const rejected = run(env, [hook], JSON.stringify(values('keyed', { MODEL_PROVIDER_MODEL: 'new-model' })));
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ['config.json']);
});
