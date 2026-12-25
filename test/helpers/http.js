import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const fakeKey = 'test-only-upstream-key';
export const probe = 'private-upstream-content';
export const input = { profile: 'test/configured-model', system: 'Give an answer.', timeout_ms: 2000 };
export const success = {
  model: 'returned-model',
  choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
};

export async function bind(t, server) {
  t.after(() => {
    if (!server.listening) return;
    return new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

export async function upstream(t, handler = (_req, res) => res.end(JSON.stringify(success))) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { url, method, headers } = req;
    const rawBody = Buffer.concat(chunks).toString('utf8');
    calls.push({ url, method, headers, rawBody, body: rawBody ? JSON.parse(rawBody) : null });
    handler(req, res);
  });
  const url = await bind(t, server);
  return { url, calls, server };
}

export function profile(url, overrides = {}) {
  return { name: 'test', base_url: `${url}/v1/`, model: 'configured-model', api_key: fakeKey, vision: true, ...overrides };
}

export function infer(url, request = input, options = {}) {
  return fetch(`${url}/v1/infer`, { method: 'POST', body: JSON.stringify(request), ...options });
}

export async function errorResponse(response, status, code, recoverable) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'recoverable']);
  const { error } = body;
  assert.equal(error.code, code);
  assert.equal(error.recoverable, recoverable);
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.length > 0);
  assert.ok(!error.message.includes(probe));
  assert.ok(!error.message.includes(fakeKey));
}

export function endpoint(url, overrides = {}) {
  return {
    id: 'test',
    base_url: `${url}/v1/`,
    api_key: fakeKey,
    models: { 'configured-model': { enabled: true, vision: true } },
    ...overrides,
  };
}
