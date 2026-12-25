// Covers the management CLI, configuration writes and locking, model refresh, and the upgrade hook.
// Run for changes to admin commands, configuration migration or locking, or model cache refresh.
// Also run when model settings change the upstream request body. Skip for documentation-only changes.
// Uses temporary ZYLOS_DIR, ephemeral loopback ports, and fake keys. Subprocesses
// inherit HOME and resolve the component data directory from the temporary ZYLOS_DIR.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bind, fakeKey, infer, input, profile, upstream } from './helpers/http.js';
import { createProvider } from '../src/provider.js';
import { createConfigLoader } from '../src/lib/config.js';

const budget = { timeout: 9000 };
const adminScript = fileURLToPath(new URL('../scripts/admin.js', import.meta.url));
const upgradeHook = fileURLToPath(new URL('../hooks/post-upgrade.js', import.meta.url));

function environment(t) {
  const root = mkdtempSync(join(tmpdir(), 'provider-admin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'components/model-provider');
  mkdirSync(dir, { recursive: true });
  const run = (script, args, input, nodeArgs = []) => new Promise(resolve => {
    const child = spawn(process.execPath, [...nodeArgs, script, ...args], { env: { ...process.env, ZYLOS_DIR: root } });
    t.after(() => child.kill());
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
  return {
    dir,
    file: join(dir, 'config.json'),
    cache: join(dir, 'models-cache.json'),
    run,
    async admin(args, input, expectedCode = 0) {
      const result = await run(adminScript, [...args, '--json'], input);
      assert.equal(result.code, expectedCode, result.stdout + result.stderr);
      assert.ok(!(result.stdout + result.stderr).includes(fakeKey));
      return JSON.parse(result.stdout);
    },
  };
}

test('manages listed and unlisted models and keeps the cache after a failed refresh', budget, async t => {
  const env = environment(t);
  let models = ['org/text', 'org/vision'];
  let status = 200;
  const target = await upstream(t, (_req, res) => {
    res.writeHead(status).end(JSON.stringify({ data: models.map(id => ({ id })) }));
  });
  assert.equal((await env.admin(['endpoint', 'add', 'test', '--base-url', target.url + '/v1', '--api-key-stdin'], fakeKey + '\n')).refresh.count, 2);
  assert.equal(statSync(env.cache).mode & 0o777, 0o600);
  assert.ok(!readFileSync(env.cache, 'utf8').includes(fakeKey));
  assert.equal((await env.admin(['endpoint', 'list']))[0].has_api_key, true);
  const initial = await env.admin(['models', 'list', 'test', '--search', 'VISION']);
  assert.deepEqual(initial, [{ id: 'test/org/vision', enabled: false, listed: true, vision: false, json_mode: false, stream: false, max_tokens_param: 'max_tokens' }]);
  assert.match((await env.admin(['models', 'enable', 'test/absent'], undefined, 1)).error, /--unlisted/);
  await env.admin(['models', 'enable', 'test/absent', '--unlisted']);
  await env.admin(['models', 'enable', 'test/org/vision', '--vision', 'true']);
  await env.admin(['models', 'set', 'test/org/vision', '--json-mode', 'true', '--max-tokens-param', 'max_completion_tokens']);
  await env.admin(['models', 'disable', 'test/absent']);
  status = 500;
  const before = readFileSync(env.cache, 'utf8');
  assert.equal((await env.admin(['models', 'refresh'], undefined, 1))[0].ok, false);
  assert.equal(readFileSync(env.cache, 'utf8'), before);
  status = 200;
  models = ['org/text'];
  assert.deepEqual((await env.admin(['models', 'refresh', 'test']))[0].unlisted_enabled, ['test/org/vision']);
  assert.deepEqual(await env.admin(['models', 'list', '--enabled']), [
    { id: 'test/org/vision', enabled: true, listed: false, vision: true, json_mode: true, stream: false, max_tokens_param: 'max_completion_tokens' },
  ]);
  assert.match((await env.admin(['endpoint', 'update', 'test', '--api-key', fakeKey], undefined, 1)).error, /stdin/);
  const provider = await bind(t, createProvider(createConfigLoader(env.file)));
  const info = await fetch(provider + '/v1/info');
  const body = await info.text();
  assert.ok(!body.includes(fakeKey));
  assert.deepEqual(JSON.parse(body).infer.profiles, [{ name: 'test/org/vision', vision: true }]);

  writeFileSync(env.file, '{"api_key": ' + fakeKey + '}');
  const invalid = await env.run(adminScript, ['endpoint', 'list']);
  assert.equal(invalid.code, 1);
  assert.ok(!(invalid.stdout + invalid.stderr).includes(fakeKey.slice(0, 8)));
  assert.match(invalid.stderr, /Configuration file is not valid JSON/);
});

test('rejects invalid model settings without changing the configuration', budget, async t => {
  const env = environment(t);
  writeFileSync(env.file, JSON.stringify({
    version: 2,
    endpoints: [{ id: 'test', base_url: 'http://127.0.0.1', models: {} }],
  }));
  const before = readFileSync(env.file);
  await env.admin(['models', 'enable', 'test/x', '--unlisted', '--max-tokens-param', 'bogus'], undefined, 1);
  assert.deepEqual(readFileSync(env.file), before);
});

test('serializes concurrent writes, recovers a stale lock and requires an origin-change key decision', budget, async t => {
  const env = environment(t);
  const target = await upstream(t, (_req, res) => res.end('{"data":[]}'));
  const other = await upstream(t, (_req, res) => res.end('{"data":[]}'));
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise(resolve => dead.once('close', resolve));
  writeFileSync(join(env.dir, 'config.lock'), String(dead.pid));
  await env.admin(['endpoint', 'add', 'test', '--base-url', target.url, '--api-key-stdin'], fakeKey);
  // Widen the read/write race without introducing sleeps into runtime code.
  const delayWrite = ['--import', new URL('./fixtures/delay-config-write.js', import.meta.url).href];
  const results = await Promise.all([
    env.run(adminScript, ['models', 'enable', 'test/first', '--unlisted', '--json'], undefined, delayWrite),
    env.run(adminScript, ['models', 'enable', 'test/second', '--unlisted', '--json'], undefined, delayWrite),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /^Delayed configuration write$/m);
  }
  assert.deepEqual((await env.admin(['models', 'list', '--enabled'])).map(model => model.id), ['test/first', 'test/second']);
  const before = readFileSync(env.file, 'utf8');
  assert.match((await env.admin(['endpoint', 'update', 'test', '--base-url', other.url], undefined, 1)).error, /Changing origin/);
  assert.equal(readFileSync(env.file, 'utf8'), before);
  assert.equal(other.calls.length, 0);
  await env.admin(['endpoint', 'update', 'test', '--base-url', other.url, '--clear-api-key']);
  assert.equal(other.calls[0].headers.authorization, undefined);
  await env.admin(['endpoint', 'update', 'test', '--api-key-stdin'], fakeKey);
  await env.admin(['endpoint', 'update', 'test', '--base-url', other.url + '/other-path']);
  assert.equal(other.calls.at(-1).headers.authorization, `Bearer ${fakeKey}`);
});

test('discards slow refreshes after a key change, removal or recreation', budget, async t => {
  const env = environment(t);
  let hold = false;
  let pending;
  const target = await upstream(t, (_req, res) => {
    if (hold) pending.resolve(res);
    else res.end('{"data":[{"id":"cached"}]}');
  });
  const add = () => env.admin(['endpoint', 'add', 'test', '--base-url', target.url]);
  await add();
  const cacheEntry = () => JSON.parse(readFileSync(env.cache, 'utf8')).test;
  for (const change of ['key', 'remove', 'recreate']) {
    const oldVersion = cacheEntry().rev;
    hold = true;
    pending = Promise.withResolvers();
    const refresh = env.admin(['models', 'refresh', 'test'], undefined, 1);
    const stalled = await pending.promise;
    hold = false;
    if (change === 'key') {
      const updating = pending = Promise.withResolvers();
      hold = true;
      const update = env.admin(['endpoint', 'update', 'test', '--api-key-stdin'], fakeKey);
      const current = await updating.promise;
      assert.equal(cacheEntry().rev, oldVersion);
      assert.deepEqual(await env.admin(['models', 'list', 'test']), []);
      hold = false;
      current.end('{"data":[{"id":"cached"}]}');
      await update;
    } else {
      await env.admin(['endpoint', 'remove', 'test']);
      if (change === 'recreate') await add();
    }
    stalled.end('{"data":[{"id":"stale"}]}');
    assert.match((await refresh)[0].error, /changed during refresh/);
    if (change === 'remove') {
      assert.equal(cacheEntry(), undefined);
      await add();
    } else {
      assert.notEqual(cacheEntry().rev, oldVersion);
      assert.deepEqual(cacheEntry().models, ['cached']);
    }
  }
});

test('upgrade and admin use the same legacy names and retain the first backup', budget, async t => {
  const env = environment(t);
  const target = await upstream(t);
  const raw = JSON.stringify({ profiles: [
    profile(target.url, { name: 'old' }),
    profile(target.url, { name: 'different', vision: false }),
    profile(target.url, { name: 'invalid', vision: 'bad' }),
  ] });
  writeFileSync(env.file, raw);
  const before = await env.admin(['models', 'list', '--enabled']);
  assert.equal(readFileSync(env.file, 'utf8'), raw);
  const hook = await env.run(upgradeHook, []);
  assert.equal(hook.code, 0, hook.stderr);
  assert.match(hook.stdout, /"old" → "127-/);
  assert.match(hook.stdout, /Rollback/);
  assert.match(hook.stderr, /Skipped Profile 3/);
  assert.match(hook.stderr, /Capability conflict/);
  assert.ok(!(hook.stdout + hook.stderr).includes(fakeKey));
  assert.deepEqual(await env.admin(['models', 'list', '--enabled']), before);
  const backup = join(env.dir, 'config.v1.bak.json');
  assert.equal(readFileSync(backup, 'utf8'), raw);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(env.file)).endpoints.every(endpoint => typeof endpoint.rev === 'string'), true);
  const migratedConfig = readFileSync(env.file);
  const repeatedHook = await env.run(upgradeHook, []);
  assert.equal(repeatedHook.code, 0, repeatedHook.stderr);
  assert.equal(repeatedHook.stdout, '');
  assert.deepEqual(readFileSync(env.file), migratedConfig);
  writeFileSync(env.file, raw);
  const firstModel = before.find(model => model.vision);
  await env.admin(['models', 'disable', firstModel.id]);
  assert.equal(readFileSync(backup, 'utf8'), raw);
  assert.deepEqual(await env.admin(['models', 'list', '--enabled']), before.filter(model => !model.vision));
});

test('models enable and set store stream and models list displays it', budget, async t => {
  const env = environment(t);
  writeFileSync(env.file, JSON.stringify({
    version: 2,
    endpoints: [{ id: 'test', base_url: 'http://127.0.0.1', models: { existing: { enabled: true } } }],
  }));
  assert.equal((await env.admin(['models', 'list']))[0].stream, false);
  await env.admin(['models', 'enable', 'test/new', '--unlisted', '--stream', 'true']);
  const listArgs = ['models', 'list', 'test', '--search', 'new'];
  assert.equal((await env.admin(listArgs))[0].stream, true);
  const before = readFileSync(env.file, 'utf8');
  assert.match((await env.admin(['models', 'set', 'test/new', '--stream', 'yes'], undefined, 1)).error, /--stream/);
  assert.equal(readFileSync(env.file, 'utf8'), before);
  await env.admin(['models', 'set', 'test/new', '--stream', 'false']);
  assert.equal((await env.admin(listArgs))[0].stream, false);
});

test('reasoning effort CLI sets, lists, preserves and clears a model setting', budget, async t => {
  const env = environment(t);
  writeFileSync(env.file, JSON.stringify({
    version: 2, endpoints: [{ id: 'test', base_url: 'https://example.test', models: {} }],
  }));
  const name = 'test/model';
  const getModel = async () => (await env.admin(['models', 'list']))[0];
  await env.admin(['models', 'set', name, '--reasoning-effort', 'custom_1-level']);
  assert.equal((await getModel()).enabled, false);
  assert.equal((await getModel()).reasoning_effort, 'custom_1-level');

  await env.admin(['models', 'enable', name, '--unlisted', '--reasoning-effort', 'none']);
  await env.admin(['models', 'set', name, '--stream', 'true']);
  assert.equal((await getModel()).enabled, true);
  assert.equal((await getModel()).reasoning_effort, 'none');
  const table = await env.run(adminScript, ['models', 'list']);
  assert.equal(table.code, 0);
  assert.match(table.stdout, /reasoning_effort/);
  assert.match(table.stdout, /'none'/);

  await env.admin(['models', 'set', name, '--clear-reasoning-effort']);
  assert.equal(Object.hasOwn(await getModel(), 'reasoning_effort'), false);
  const model = JSON.parse(readFileSync(env.file)).endpoints[0].models.model;
  assert.deepEqual(model, { enabled: true, stream: true });

  await env.admin(['models', 'set', name, '--reasoning-effort', 'a'.repeat(32)]);
  await env.admin(['models', 'enable', name, '--unlisted']);
  assert.equal((await getModel()).reasoning_effort, 'a'.repeat(32));
  await env.admin(['models', 'enable', name, '--unlisted', '--clear-reasoning-effort']);
  assert.equal(Object.hasOwn(await getModel(), 'reasoning_effort'), false);
});

test('reasoning effort CLI rejects invalid or conflicting options without writing', budget, async t => {
  const env = environment(t);
  writeFileSync(env.file, JSON.stringify({
    version: 2, endpoints: [{ id: 'test', base_url: 'https://example.test', models: {
      model: { enabled: true, reasoning_effort: 'none' },
    } }],
  }));
  const before = readFileSync(env.file, 'utf8');
  for (const value of ['', ' ', 'none\n', 'High', 'a'.repeat(33)]) {
    const result = await env.admin(['models', 'set', 'test/model', '--reasoning-effort', value], undefined, 1);
    assert.match(result.error, /Invalid reasoning_effort/);
    assert.equal(readFileSync(env.file, 'utf8'), before);
  }
  for (const [command, flags] of [['set', []], ['enable', ['--unlisted']]]) {
    const result = await env.admin([
      'models', command, 'test/model', ...flags, '--reasoning-effort', 'none', '--clear-reasoning-effort',
    ], undefined, 1);
    assert.match(result.error, /--reasoning-effort.*--clear-reasoning-effort/);
    assert.equal(readFileSync(env.file, 'utf8'), before);
  }
});

for (const stream of [false, true]) {
  test(`reasoning effort reaches the upstream and clears on the next request (stream=${stream})`, budget, async t => {
    const env = environment(t);
    const target = stream ? await upstream(t, (_req, res) => {
      const event = data => 'data: ' + JSON.stringify(data) + '\n\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(event({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
        + event({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }) + 'data: [DONE]\n\n');
    }) : await upstream(t);
    writeFileSync(env.file, JSON.stringify({
      version: 2, endpoints: [{ id: 'test', base_url: target.url, models: {
        primary: { enabled: true, stream }, sibling: { enabled: true, stream },
      } }],
    }));
    const url = await bind(t, createProvider(createConfigLoader(env.file)));
    async function check(model, effort) {
      const before = target.calls.length;
      const res = await infer(url, { ...input, profile: 'test/' + model });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).ok, true);
      assert.equal(target.calls.length, before + 1);
      const { method, body } = target.calls[before];
      assert.equal(method, 'POST');
      assert.equal(body.model, model);
      assert.equal(body.stream, stream ? true : undefined);
      assert.equal(Object.hasOwn(body, 'reasoning_effort'), effort !== undefined);
      assert.equal(body.reasoning_effort, effort);
    }

    await check('primary');
    await env.admin(['models', 'set', 'test/primary', '--reasoning-effort', 'none']);
    await check('primary', 'none');
    await check('sibling');
    await env.admin(['models', 'set', 'test/primary', '--clear-reasoning-effort']);
    await check('primary');
  });
}
