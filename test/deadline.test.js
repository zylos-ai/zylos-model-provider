// Covers upstream cancellation and deadline handling through the provider
// HTTP handler. Run when request lifetime or timeout logic changes. Endpoints
// use ephemeral loopback ports and require no installed Core or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../src/lib/config.js';
import { createProvider } from '../src/provider.js';
import { remainingBudget } from '../src/lib/upstream.js';
import { bind, errorResponse, infer, input, endpoint, upstream } from './helpers/http.js';

const options = { timeout: 7000 };

test('rejects expired, invalid and missing deadlines before contacting upstream', options, async t => {
  const target = await upstream(t);
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  await errorResponse(await infer(url, { ...input, deadline_ms: Date.now() - 100 }), 504, 'provider_timeout', true);
  for (const request of [
    { ...input, deadline_ms: 'invalid' },
    { ...input, deadline_ms: null },
    { ...input, timeout_ms: undefined },
    { ...input, timeout_ms: 0 },
  ]) {
    await errorResponse(await infer(url, request), 400, 'invalid_request', false);
  }
  assert.equal(target.calls.length, 0);
});

test('aborts before headers at the fallback timeout and during the body at the deadline', options, async t => {
  for (const phase of ['headers', 'body', 'rate-limited body']) {
    await t.test(phase, async st => {
      const closed = Promise.withResolvers();
      const target = await upstream(st, (_req, res) => {
        res.once('close', closed.resolve);
        if (phase !== 'headers') {
          const rateLimited = phase === 'rate-limited body';
          res.writeHead(rateLimited ? 429 : 200, { 'Content-Type': 'application/json' });
          res.write(rateLimited ? '{"error":' : '{"choices":');
        }
      });
      const url = await bind(st, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
      const request = phase !== 'headers'
        ? { ...input, deadline_ms: Date.now() + 200 }
        : { ...input, timeout_ms: 200 };
      const started = performance.now();
      await errorResponse(await infer(url, request), 504, 'provider_timeout', true);
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 160 && elapsed < 1800, `Elapsed: ${elapsed} ms`);
      assert.equal(target.calls.length, 1);
      await closed.promise;
    });
  }
});

test('cancels the upstream request when the caller disconnects', options, async t => {
  const observed = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const target = await upstream(t, (_req, res) => {
    res.once('close', closed.resolve);
    observed.resolve();
  });
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = infer(url, { ...input, timeout_ms: 60_000 }, { signal: controller.signal });
  const aborted = assert.rejects(response, { name: 'AbortError' });
  await observed.promise;
  controller.abort();
  await aborted;
  await closed.promise;
  assert.equal(target.calls.length, 1);
});

test('caps both deadline and fallback timer budgets at sixty seconds', () => {
  assert.equal(remainingBudget({ deadline_ms: 125_000, timeout_ms: 10 }, 5000), 60_000);
  assert.equal(remainingBudget({ timeout_ms: 120_000 }, 5000), 60_000);
  assert.equal(remainingBudget({ deadline_ms: 5050, timeout_ms: 1000 }, 5000), 50);
});

test('rejects a deadline at or before the current time', () => {
  const now = 5000;
  for (const deadline_ms of [now, now - 1]) {
    assert.throws(() => remainingBudget({ deadline_ms, timeout_ms: 1000 }, now), {
      code: 'provider_timeout',
      status: 504,
    });
  }
});
