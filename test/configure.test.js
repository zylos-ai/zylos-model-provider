// Covers configuration changes through the actual configure hook and
// startup/discovery behavior. Run for config, hook or startup changes.
// Child processes use an isolated HOME and ZYLOS_DIR and cannot bind a
// provider port in the entrypoint cases. No PM2, Core or external service runs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createProvider } from '../src/provider.js';
import { collectProfiles, convertLegacyConfig, validateConfig } from '../src/lib/config.js';
import { bind, errorResponse, fakeKey, infer, profile, upstream } from './helpers/http.js';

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
    MODEL_PROVIDER_ENDPOINT: name,
    MODEL_PROVIDER_BASE_URL: 'http://127.0.0.1:12345/v1/',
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

test('configure saves a private endpoint even if model listing fails', { timeout: 7000 }, async t => {
  const { env, file, dir } = sandbox(t);
  const target = await upstream(t, (_req, res) => { res.statusCode = 404; res.end(); });
  const configure = object => new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', observer, hook], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ MODEL_PROVIDER_BASE_URL: target.url + '/v1', ...object }));
  });
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o755);
  const configured = await configure({ MODEL_PROVIDER_ENDPOINT: 'keyed', MODEL_PROVIDER_API_KEY: fakeKey });
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.stdout, /Temporary configuration mode: 600/);
  assert.match(configured.stderr, /Run models refresh/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.ok(!(configured.stdout + configured.stderr).includes(fakeKey));
  const blank = await configure({ MODEL_PROVIDER_ENDPOINT: 'unkeyed', MODEL_PROVIDER_API_KEY: '' });
  assert.equal(blank.status, 0, blank.stderr);
  const config = JSON.parse(readFileSync(file));
  assert.deepEqual(config.endpoints.map(({ id, base_url, api_key, models }) => ({ id, base_url, api_key, models })), [
    { id: 'keyed', base_url: target.url + '/v1', api_key: fakeKey, models: {} },
    { id: 'unkeyed', base_url: target.url + '/v1', api_key: undefined, models: {} },
  ]);
  assert.deepEqual(target.calls.map(call => call.headers.authorization), [`Bearer ${fakeKey}`, undefined]);
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('configure explains known input errors without echoing the input', { timeout: 7000 }, t => {
  const { env, file, dir } = sandbox(t);
  const existing = { version: 2, endpoints: [{
    id: 'keyed', base_url: 'http://127.0.0.1/v1', models: {},
  }] };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(existing));
  for (const [input, hint] of [
    [JSON.stringify(values('keyed', { MODEL_PROVIDER_API_KEY: fakeKey })), /Use endpoint update/],
    [JSON.stringify(values('BAD', { MODEL_PROVIDER_API_KEY: fakeKey })), /Endpoint ID must contain/],
    [JSON.stringify(values('new', { MODEL_PROVIDER_BASE_URL: 'invalid', MODEL_PROVIDER_API_KEY: fakeKey })), /Invalid upstream URL/],
    [JSON.stringify(values('new', { MODEL_PROVIDER_API_KEY: fakeKey + ' ' })), /Invalid API key/],
    [JSON.stringify(values('new', { MODEL_PROVIDER_BASE_URL: 'http://192.0.2.1', MODEL_PROVIDER_API_KEY: fakeKey })), /require HTTPS or loopback/],
    [`{"MODEL_PROVIDER_API_KEY":"${fakeKey}" invalid}`, /Could not save provider configuration/],
  ]) {
    const result = run(env, [hook], input);
    assert.equal(result.status, 1);
    assert.match(result.stderr, hint);
    assert.ok(!(result.stdout + result.stderr).includes(fakeKey));
  }
  assert.deepEqual(JSON.parse(readFileSync(file)), existing);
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

test('keeps the first duplicate profile and reports the later duplicate', () => {
  const config = { profiles: [
    profile('http://127.0.0.1', { model: 'first', vision: true }),
    profile('http://127.0.0.1', { model: 'second', vision: false }),
  ] };
  const warnings = [];
  const profiles = collectProfiles(config, message => warnings.push(message));
  assert.equal(profiles.size, 1);
  assert.equal(profiles.get('test').model, 'first');
  assert.equal(warnings.length, 1);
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
