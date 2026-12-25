import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { validateConfig } from '../src/lib/config.js';
import * as upstreamApi from '../src/lib/upstream.js';
import { createProvider } from '../src/provider.js';
import { bind, endpoint, errorResponse, infer, input, success, upstream } from './helpers/http.js';

const budget = { timeout: 5000 };
const cachedUsage = { ...success.usage, prompt_tokens_details: { cached_tokens: 3 } };

// Chunk shapes follow the OpenAI and Model Studio Chat Completions examples.
// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// https://www.alibabacloud.com/help/en/model-studio/qwen-api-reference
const event = data => 'data: ' + JSON.stringify(data) + '\n\n';
const chunk = (delta, finish_reason = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
const answer = chunk({ content: 'answer' });
const finish = chunk({}, 'stop');
const usage = event({ choices: [], usage: cachedUsage });
const done = 'data: [DONE]\n\n';
const complete = answer + finish + usage;

async function setup(t, handler, stream = true) {
  const target = await upstream(t, handler);
  const config = validateConfig({ version: 2, endpoints: [endpoint(target.url, {
    models: { 'configured-model': { enabled: true, stream } },
  })] });
  return { url: await bind(t, createProvider(() => config)), target };
}

function sendStream(res, bytes) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(bytes);
}

async function result(response, text = 'answer', backend = 'configured-model') {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, text, backend, usage: { input_tokens: 4, output_tokens: 2, cached_input_tokens: 3 },
  });
}

test('stream off preserves the serialized upstream request', budget, async t => {
  const { url, target } = await setup(t, (_req, res) => res.end(JSON.stringify(success)), false);
  const original = JSON.stringify({ model: 'configured-model', messages: [{ role: 'system', content: input.system }] });
  const response = await infer(url);
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(target.calls[0].rawBody, original);
});

test('assembles choice zero from SSE split across bytes and multiple events per write', budget, async t => {
  const initial = ': heartbeat\r\n\r\nevent: ping\r\n\r\n'
    + 'data: {"model":"resolved","usage":null,\r\n'
    + 'data: "choices":[{"index":1,"delta":{"content":"other"}},'
    + '{"index":0,"delta":{"content":"你","reasoning_content":"hidden"}}]}\r\n\r\n';
  const { url, target } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    void (async () => {
      for (const byte of Buffer.from(initial)) {
        if (res.destroyed) return;
        res.write(Buffer.of(byte));
        await setImmediate();
      }
      const trailingChunk = event({ choices: [], usage: null });
      if (!res.destroyed) res.end(chunk({}) + chunk({ content: '好' }) + finish + usage + trailingChunk + done);
    })();
  });
  await result(await infer(url), '你好', 'resolved');
  assert.deepEqual(target.calls[0].body, {
    model: 'configured-model', messages: [{ role: 'system', content: input.system }],
    stream: true, stream_options: { include_usage: true },
  });
});

test('discards an unterminated last event and accepts EOF after complete usage', budget, async t => {
  const { url } = await setup(t, (_req, res) => {
    sendStream(res, complete + 'data: {"error":"discard this"}\n');
    res.end();
  });
  await result(await infer(url));
});

test('returns after transport disconnect following finish and valid usage', budget, async t => {
  const { url } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(complete, () => setTimeout(() => res.destroy(), 75));
  });
  await result(await infer(url));
});

for (const [name, delta, reason, message] of [
  ['refusal followed by stop', { refusal: 'refused' }, 'stop', { refusal: 'refused' }],
  ['tool calls followed by stop', { tool_calls: [{ index: 0 }] }, 'stop', { tool_calls: [{}] }],
  ['content filter', {}, 'content_filter', {}],
]) {
  test('matches JSON error for ' + name, budget, async t => {
    const { url } = await setup(t, (_req, res) => {
      sendStream(res, answer + chunk(delta) + chunk({}, reason) + usage + done);
      res.end();
    });
    const fallback = await setup(t, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...success, choices: [{ message: { content: 'answer', ...message }, finish_reason: reason }] }));
    });
    const response = await infer(url);
    const json = await infer(fallback.url);
    await errorResponse(response.clone(), 502, 'provider_error', true);
    assert.deepEqual(await response.json(), await json.json());
  });
}

test('length succeeds with partial and absent content', budget, async t => {
  for (const content of ['partial', undefined]) {
    const { url } = await setup(t, (_req, res) => {
      sendStream(res, chunk({ content }, 'length') + usage + done);
      res.end();
    });
    await result(await infer(url), content ?? '');
  }
});

for (const [name, bytes, detail] of [
  ['EOF before finish', answer + usage],
  ['EOF without usage', answer + finish, 'Upstream returned invalid token usage'],
  ['DONE without finish', answer + usage + done],
  ['DONE without usage', answer + finish + done, 'Upstream returned invalid token usage'],
  ['DONE with invalid usage', answer + finish + event({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 2 } }) + done],
  ['malformed JSON before completion', answer + 'data: {\n\n'],
  ['explicit error before completion', answer + event({ error: { message: 'private-upstream-content' } }), 'Upstream reported a stream error'],
  ['malformed JSON after completion', complete + 'data: {\n\n'],
  ['invalid choices after completion', complete + event({ choices: 'invalid' }), 'Upstream returned an invalid stream event'],
  ['explicit error after completion', complete + event({ error: { message: 'private-upstream-content' } }), 'Upstream reported a stream error'],
  ['named error event after completion', complete + 'event: error\ndata: {"message":"private-upstream-content"}\n\n', 'Upstream reported a stream error'],
]) {
  test('rejects ' + name, budget, async t => {
    const { url } = await setup(t, (_req, res) => {
      sendStream(res, bytes);
      res.end();
    });
    const response = await infer(url);
    await errorResponse(response.clone(), 502, 'provider_error', true);
    if (detail) assert.equal((await response.json()).error.message, detail + ' (upstream HTTP 200)');
  });
}

test('rejects transport disconnect before finish even with usage', budget, async t => {
  const { url } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(answer + usage, () => setTimeout(() => res.destroy(), 75));
  });
  await errorResponse(await infer(url), 502, 'provider_error', true);
});

for (const [label, bytes, expected] of [
  ['DONE', complete + done, 200],
  ['bad event', complete + 'data: {\n\n', 502],
  ['timeout mid-stream', answer, 504],
  ['timeout after complete usage', complete, 504],
]) {
  test('closes the live upstream after ' + label, budget, async t => {
    const { promise: closed, resolve } = Promise.withResolvers();
    const { url } = await setup(t, (_req, res) => {
      res.once('close', resolve);
      sendStream(res, bytes);
    });
    const response = await infer(url, { ...input, timeout_ms: expected === 504 ? 250 : 2000 });
    if (expected === 200) await result(response);
    else await errorResponse(response, expected, expected === 504 ? 'provider_timeout' : 'provider_error', true);
    await closed;
  });
}

test('caller disconnect closes an open upstream stream', budget, async t => {
  const { promise: opened, resolve: onOpen } = Promise.withResolvers();
  const { promise: closed, resolve: onClose } = Promise.withResolvers();
  const { url } = await setup(t, (_req, res) => {
    res.once('close', onClose);
    sendStream(res, answer);
    onOpen();
  });
  const controller = new AbortController();
  const rejected = assert.rejects(infer(url, { ...input, timeout_ms: 4000 }, { signal: controller.signal }), { name: 'AbortError' });
  await opened;
  controller.abort();
  await rejected;
  await Promise.race([closed, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('caller disconnect did not close upstream')), 1500);
    t.after(() => clearTimeout(timer));
  })]);
});

test('accepts JSON fallback and includes only valid reported cache counts', budget, async t => {
  for (const [count, present] of [[3, true], [0, true], [undefined, false], [null, false], [-1, false], [1.5, false], ['1', false], [5, false]]) {
    for (const stream of [true, false]) {
      const { url } = await setup(t, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ...success, usage: {
          ...success.usage, prompt_tokens_details: count === undefined ? undefined : { cached_tokens: count },
        } }));
      }, stream);
      const response = await infer(url);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        ok: true, text: 'answer', backend: 'returned-model',
        usage: { input_tokens: 4, output_tokens: 2, ...(present ? { cached_input_tokens: count } : {}) },
      });
    }
  }
});

test('preserves HTTP error mapping when upstream rejects streaming options', budget, async t => {
  const { url, target } = await setup(t, (_req, res) => res.writeHead(400).end());
  await errorResponse(await infer(url), 400, 'invalid_request', false);
  assert.deepEqual(target.calls[0].body.stream_options, { include_usage: true });
});

test('size cap includes comment and whitespace bytes and cancels one byte above it', budget, async t => {
  const bytes = ': 你 \n\n' + complete + done;
  const limit = Buffer.byteLength(bytes);
  const { promise: closed, resolve } = Promise.withResolvers();
  const target = await upstream(t, (req, res) => {
    if (req.url.endsWith('/over')) {
      res.once('close', resolve);
      sendStream(res, ' ' + bytes);
    } else {
      sendStream(res, bytes);
      res.end();
    }
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const { signal } = controller;
  const exact = await fetch(target.url + '/exact', { signal });
  assert.equal((await upstreamApi.readStream(exact, signal, limit)).choices[0].message.content, 'answer');
  const over = await fetch(target.url + '/over', { signal });
  await assert.rejects(upstreamApi.readStream(over, signal, limit), { code: 'provider_error' });
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('size limit did not close upstream')), 500);
    })]);
  } finally {
    clearTimeout(timer);
  }
});

test('stream configuration defaults to false and rejects non-booleans', () => {
  const models = validateConfig({ version: 2, endpoints: [endpoint('http://127.0.0.1', { models: {
    defaulted: { enabled: true }, invalid: { enabled: true, stream: 'true' }, optedIn: { enabled: true, stream: true },
  } })] }).endpoints.get('test').models;
  assert.equal(models.get('defaulted').stream, false);
  assert.equal(models.has('invalid'), false);
  assert.equal(models.get('optedIn').stream, true);
});
