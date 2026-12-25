// Covers the provider HTTP contract and upstream request/response boundary.
// Run when provider routing, conversion, error mapping or validation changes.
// Config-only changes can use the configure suite. Every socket here uses an
// ephemeral loopback port and every profile uses a fake upstream and key.
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../src/lib/config.js';
import { createProvider } from '../src/provider.js';
import { bind, errorResponse, fakeKey, infer, input, probe, endpoint, success, upstream } from './helpers/http.js';

const options = { timeout: 7000 };

test('converts ordered text and image messages and returns provider usage', options, async t => {
  const target = await upstream(t);
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  const response = await infer(url, {
    ...input,
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: [
        { type: 'text', text: 'start' },
        { type: 'image_base64', media_type: 'image/png', data: 'YWJj' },
        { type: 'text', text: 'end' },
        { type: 'image_base64', media_type: 'image/jpeg', data: 'ZGVm' },
      ] },
    ],
    response_format: 'json',
    max_tokens: 12,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, text: 'answer', backend: 'returned-model', usage: { input_tokens: 4, output_tokens: 2 },
  });
  assert.equal(target.calls.length, 1);
  const [call] = target.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/v1/chat/completions');
  assert.equal(call.headers['content-type'], 'application/json');
  assert.equal(call.headers.authorization, `Bearer ${fakeKey}`);
  assert.deepEqual(call.body, {
    model: 'configured-model',
    messages: [
      { role: 'system', content: input.system },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: [
        { type: 'text', text: 'start' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
        { type: 'text', text: 'end' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,ZGVm' } },
      ] },
    ],
    max_tokens: 12,
  });
});

test('applies only the opted-in JSON format and selected token cap', options, async t => {
  const target = await upstream(t);
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [
    endpoint(target.url, { api_key: undefined }),
    endpoint(target.url, { id: 'opt-in', models: { 'configured-model': { enabled: true, json_mode: true, max_tokens_param: 'max_completion_tokens' } } }),
  ] })));
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }];
  for (const [name, request, fields] of [
    ['opt-in/configured-model', { response_format: 'json', max_tokens: 9 }, { response_format: { type: 'json_object' }, max_completion_tokens: 9 }],
    ['opt-in/configured-model', { response_format: 'text' }, {}],
    ['test/configured-model', {}, {}],
  ]) {
    const before = target.calls.length;
    const response = await infer(url, { ...input, profile: name, messages, ...request });
    assert.equal(response.status, 200);
    await response.json();
    assert.equal(target.calls.length, before + 1);
    assert.deepEqual(target.calls[before].body, {
      model: 'configured-model', messages: [{ role: 'system', content: input.system }, ...messages], ...fields,
    });
  }
  assert.equal(target.calls.at(-1).headers.authorization, undefined);
});

test('discovery exposes only profile name and vision', options, async t => {
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint('http://127.0.0.1')] })));
  const response = await fetch(`${url}/v1/info`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { protocol: 1, infer: { batch: true, profiles: [{ name: 'test/configured-model', vision: true }] } });
});

test('returns empty or truncated text and falls back to the configured model', options, async t => {
  let body;
  const target = await upstream(t, (_req, res) => res.end(JSON.stringify(body)));
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  for (const [model, content, reason] of [
    [undefined, '', 'stop'], [73, 'partial', 'length'],
    ['returned-model', null, 'length'], ['returned-model', undefined, 'length'],
  ]) {
    body = { ...success, model, choices: [{ message: { content }, finish_reason: reason }] };
    const response = await infer(url);
    assert.equal(response.status, 200);
    const { text, backend, usage } = await response.json();
    assert.equal(text, content ?? '');
    assert.equal(backend, typeof model === 'string' ? model : 'configured-model');
    assert.deepEqual(usage, { input_tokens: 4, output_tokens: 2 });
  }
});

test('rejects null text when the upstream finishes normally', options, async t => {
  const body = { ...success, choices: [{ message: { content: null }, finish_reason: 'stop' }] };
  const target = await upstream(t, (_req, res) => res.end(JSON.stringify(body)));
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  await errorResponse(await infer(url), 502, 'provider_error', true);
});

test('rejects unusable completions and invalid or absent usage', options, async t => {
  let body;
  const target = await upstream(t, (_req, res) => res.end(body));
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  const makeChoice = (message, finish_reason = 'stop') => ({ choices: [{ message, finish_reason }] });
  for (const patch of [
    { choices: undefined }, { choices: [] },
    makeChoice({ content: 'answer', refusal: probe }),
    makeChoice({ content: 'answer' }, 'content_filter'),
    makeChoice({ content: 'answer' }, 'tool_calls'),
    makeChoice({ content: 'answer' }, 'function_call'),
    makeChoice({ content: 'answer', tool_calls: [{ id: probe }] }),
    makeChoice({ content: [] }), makeChoice({ content: [] }, 'length'),
    { usage: undefined }, { usage: { prompt_tokens: 4 } },
    { usage: { prompt_tokens: -1, completion_tokens: 2 } },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(completion_tokens =>
      ({ usage: { prompt_tokens: 4, completion_tokens } })),
  ]) {
    body = JSON.stringify({ ...success, ...patch });
    await errorResponse(await infer(url), 502, 'provider_error', true);
  }
  body = `<html>${probe}</html>`;
  await errorResponse(await infer(url), 502, 'provider_error', true);
});

test('maps upstream HTTP statuses without relaying bodies or retrying', options, async t => {
  let status;
  let body;
  const target = await upstream(t, (_req, res) => {
    res.statusCode = status;
    res.end(body);
  });
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  for (const [upstreamStatus, expectedStatus, code, recoverable, payload] of [
    [401, 502, 'provider_auth_failed', false, JSON.stringify({ error: { message: probe } })],
    [401, 502, 'provider_auth_failed', false, ''],
    [403, 502, 'provider_auth_failed', false, `<html>${fakeKey}</html>`],
    [400, 400, 'invalid_request', false], [422, 400, 'invalid_request', false],
    [413, 413, 'input_too_long', false], [415, 415, 'unsupported_format', false],
    [408, 504, 'provider_timeout', true], [504, 504, 'provider_timeout', true],
    [404, 503, 'provider_not_configured', false, JSON.stringify({ error: { code: 'model_not_found' } })],
    [404, 503, 'provider_not_configured', false, ''],
    ...[418, 500, 502, 503].map(value => [value, 502, 'provider_error', true]),
  ]) {
    status = upstreamStatus;
    body = payload ?? probe;
    const before = target.calls.length;
    await errorResponse(await infer(url, { ...input, max_tokens: 3 }), expectedStatus, code, recoverable);
    assert.equal(target.calls.length, before + 1);
  }
});

test('distinguishes hard quota limits from rate limiting and forwards integer retry seconds', options, async t => {
  let value;
  let body;
  const target = await upstream(t, (_req, res) => {
    res.statusCode = 429;
    if (value !== undefined) res.setHeader('Retry-After', value);
    res.end(body);
  });
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  for (const [header, payload, forwarded] of [
    ['7', `<html>${probe}</html>`, '7'], ['0', '', '0'],
    ['Wed, 21 Oct 2015 07:28:00 GMT', '', null],
    ['-1', '', null], ['1.5', '', null], [undefined, '', null],
  ]) {
    value = header;
    body = payload;
    const before = target.calls.length;
    const response = await infer(url);
    assert.equal(response.headers.get('retry-after'), forwarded);
    await errorResponse(response, 429, 'rate_limited', true);
    assert.equal(target.calls.length, before + 1);
  }

  value = '7';
  for (const [key, quotaCode] of [
    ['code', 'insufficient_quota'], ['type', 'credit_balance_exhausted'],
    ['code', 'organization_spend_limit_exceeded'], ['type', 'project_spend_limit_exceeded'],
    ['code', 'api_key_spend_limit_exceeded'], ['type', 'organization_usage_limit_exceeded'],
  ]) {
    body = JSON.stringify({ error: { [key]: quotaCode, message: probe } });
    const response = await infer(url);
    assert.equal(response.headers.get('retry-after'), null);
    await errorResponse(response, 429, 'quota_exceeded', false);
  }
});

test('rejects upstream redirects without making a request to the destination', options, async t => {
  const destination = await upstream(t);
  let status;
  const target = await upstream(t, (_req, res) => {
    res.writeHead(status, { Location: destination.url }).end(probe);
  });
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  for (const code of [302, 307]) {
    status = code;
    await errorResponse(await infer(url), 502, 'provider_error', true);
  }
  assert.equal(target.calls.length, 2);
  assert.equal(destination.calls.length, 0);
});

test('maps a refused loopback connection to an unreachable provider', options, async t => {
  const target = await upstream(t);
  await new Promise((resolve, reject) => target.server.close(error => error ? reject(error) : resolve()));
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [endpoint(target.url)] })));
  await errorResponse(await infer(url), 502, 'provider_unreachable', true);
});

test('rejects unsupported requests and oversized bodies before any upstream call', options, async t => {
  const target = await upstream(t);
  const url = await bind(t, createProvider(() => validateConfig({ version: 2, endpoints: [
    endpoint(target.url), endpoint(target.url, { id: 'text-only', models: { 'configured-model': { enabled: true } } }),
  ] })));
  await errorResponse(await infer(url, { ...input, profile: 'missing' }), 404, 'profile_not_found', false);
  const content = [{ type: 'image_base64', media_type: 'image/png', data: 'YWJj' }];
  for (const patch of [
    { messages: [{ role: 'tool', content: 'answer' }] },
    { messages: [{ role: 'assistant', content }] },
    { profile: 'text-only/configured-model', messages: [{ role: 'user', content }] },
    { system: undefined },
    { system: undefined, messages: [] },
  ]) {
    await errorResponse(await infer(url, { ...input, ...patch }), 400, 'invalid_request', false);
  }
  await errorResponse(await infer(url, input, { body: '{' }), 400, 'invalid_request', false);
  await errorResponse(await infer(url, { ...input, system: 'x'.repeat(12 * 1024 * 1024) }), 413, 'input_too_long', false);
  assert.equal(target.calls.length, 0);
});
