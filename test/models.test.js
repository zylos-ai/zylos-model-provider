// Covers upstream model listing, response validation, size and deadline limits, and key scoping.
// Run for changes to model listing or the HTTP request handling it uses.
// Skip for documentation-only changes or changes limited to the CLI or inference routing.
// Uses ephemeral loopback ports and fake keys and does not write component data or spawn subprocesses.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchModels } from '../src/lib/models.js';
import { endpoint, fakeKey, upstream } from './helpers/http.js';

test('model lists are validated, deduplicated, sorted, capped and scoped to the endpoint key', async t => {
  const entries = Array.from({ length: 5001 }, (_, index) => ({ id: `model-${String(index).padStart(4, '0')}` })).reverse();
  const target = await upstream(t, (_req, res) => res.end(JSON.stringify({
    data: [...entries, { id: 'model-0000' }, { id: 'one two' }, { id: 'line\n' }, { id: 'é' }, { id: '' }, { id: 'x'.repeat(201) }, {}],
  })));
  const result = await fetchModels(endpoint(target.url));
  assert.equal(result.models.length, 5000);
  assert.equal(result.models[0], 'model-0000');
  assert.equal(result.models.at(-1), 'model-4999');
  assert.equal(result.truncated, 1);
  assert.equal(result.skipped, 6);
  await fetchModels(endpoint(target.url, { api_key: undefined }));
  assert.deepEqual(target.calls.map(call => [call.method, call.url, call.headers.authorization]),
    [['GET', '/v1/models', `Bearer ${fakeKey}`], ['GET', '/v1/models', undefined]]);
});

test('rejects bad status, invalid JSON, invalid shape and redirects', async t => {
  const unexpected = await upstream(t);
  let state;
  const target = await upstream(t, (_req, res) => {
    const [status, body] = state;
    res.writeHead(status, status === 302 ? { Location: unexpected.url } : {});
    res.end(body);
  });
  for (const [status, body, reason] of [
    [404, '{}', /--unlisted/], [500, '{}', /500/], [200, '{', /invalid JSON/],
    [200, '{"data":{}}', /data array/], [302, '', /redirect was rejected/],
  ]) {
    state = [status, body];
    await assert.rejects(fetchModels(endpoint(target.url)), reason);
  }
  assert.equal(unexpected.calls.length, 0);
});

test('aborts oversized chunked bodies and applies the same deadline after headers', { timeout: 4000 }, async t => {
  const oversized = await upstream(t, (_req, res) => {
    res.writeHead(200);
    res.write(Buffer.alloc(4 * 1024 * 1024));
    res.end('x');
  });
  await assert.rejects(fetchModels(endpoint(oversized.url)), /exceeds 4 MiB/);
  const stalled = await upstream(t, (_req, res) => {
    res.writeHead(200);
    res.write('{"data":[');
  });
  await assert.rejects(fetchModels(endpoint(stalled.url), 120), /timed out/);
  assert.equal(stalled.calls.length, 1);
});
