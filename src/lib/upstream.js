import { isObject } from './config.js';

const MAX_STREAM_BYTES = 16 * 1024 * 1024;

const errors = {
  invalid_request: [400, false, 'Invalid inference request'],
  unsupported_format: [415, false, 'Unsupported input format'],
  input_too_long: [413, false, 'Input is too large'],
  rate_limited: [429, true, 'Upstream rate limit reached'],
  quota_exceeded: [429, false, 'Upstream quota exhausted'],
  provider_auth_failed: [502, false, 'Upstream authentication failed'],
  provider_error: [502, true, 'Upstream inference failed'],
  provider_timeout: [504, true, 'Inference deadline exceeded'],
  provider_unreachable: [502, true, 'Could not connect to upstream'],
  provider_not_configured: [503, false, 'No valid provider profiles are configured'],
  profile_not_found: [404, false, 'Profile not found'],
};

const statusCodes = {
  400: 'invalid_request',
  401: 'provider_auth_failed',
  403: 'provider_auth_failed',
  404: 'provider_not_configured',
  408: 'provider_timeout',
  413: 'input_too_long',
  415: 'unsupported_format',
  422: 'invalid_request',
  504: 'provider_timeout',
};

const quotaCodes = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

export class ProviderError extends Error {
  constructor(code, message, upstreamStatus, retryAfter) {
    const [status, recoverable, fallback] = errors[code];
    const detail = message ?? fallback;
    super(upstreamStatus === undefined ? detail : `${detail} (upstream HTTP ${upstreamStatus})`);
    this.code = code;
    this.status = status;
    this.recoverable = recoverable;
    this.retryAfter = retryAfter;
  }
}

function invalid() {
  throw new ProviderError('invalid_request');
}

export function requestBody(modelId, capabilities, request) {
  const { system, messages, response_format, max_tokens } = request;
  if (system !== undefined && typeof system !== 'string') invalid();
  if (messages !== undefined && !Array.isArray(messages)) invalid();
  if (!system && !messages?.length) invalid();

  const body = { model: modelId, messages: [] };
  if (system !== undefined) body.messages.push({ role: 'system', content: system });
  for (const message of messages ?? []) {
    if (!isObject(message) || !['user', 'assistant'].includes(message.role)) invalid();
    const { role, content } = message;
    if (typeof content === 'string') {
      body.messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) invalid();
    const blocks = content.map(block => {
      if (block?.type === 'text' && typeof block.text === 'string') {
        return { type: 'text', text: block.text };
      }
      if (block?.type === 'image_base64' && role === 'user' && capabilities.vision
        && typeof block.media_type === 'string' && typeof block.data === 'string') {
        return { type: 'image_url', image_url: { url: `data:${block.media_type};base64,${block.data}` } };
      }
      invalid();
    });
    body.messages.push({ role, content: blocks });
  }
  if (max_tokens !== undefined) body[capabilities.max_tokens_param] = max_tokens;
  if (response_format === 'json' && capabilities.json_mode) body.response_format = { type: 'json_object' };
  if (capabilities.reasoning_effort !== undefined) body.reasoning_effort = capabilities.reasoning_effort;
  if (capabilities.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  return body;
}

export function remainingBudget({ deadline_ms, timeout_ms }, now = Date.now()) {
  if (deadline_ms !== undefined) {
    if (!Number.isFinite(deadline_ms)) invalid();
    if (deadline_ms <= now) throw new ProviderError('provider_timeout');
    return Math.min(60_000, Math.ceil(deadline_ms - now));
  }
  if (!Number.isFinite(timeout_ms) || timeout_ms <= 0) invalid();
  return Math.min(60_000, Math.ceil(timeout_ms));
}

function resultFrom(data, modelId, status) {
  const fail = message => { throw new ProviderError('provider_error', message, status); };
  if (!Array.isArray(data?.choices) || data.choices.length === 0) fail('Upstream returned no choices');
  const { message, finish_reason: reason } = data.choices[0] ?? {};
  if (typeof message?.refusal === 'string' && message.refusal !== '') fail('Upstream refused the request');
  if (reason === 'content_filter') fail('Upstream filtered the response');
  if (reason === 'tool_calls' || reason === 'function_call' || message?.tool_calls?.length > 0) {
    fail('Upstream returned a tool call');
  }
  const content = message?.content;
  const text = reason === 'length' && content == null ? '' : content;
  if (typeof text !== 'string') fail('Upstream returned no text');
  const { prompt_tokens: input, completion_tokens: output } = data.usage ?? {};
  if (!validUsage(data.usage)) fail('Upstream returned invalid token usage');
  const usage = { input_tokens: input, output_tokens: output };
  const cached = data.usage.prompt_tokens_details?.cached_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0 && cached <= input) usage.cached_input_tokens = cached;
  const backend = typeof data.model === 'string' && data.model.length > 0 ? data.model : modelId;
  return { ok: true, text, backend, usage };
}

function validUsage(usage) {
  const { prompt_tokens: input, completion_tokens: output } = usage ?? {};
  return Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0;
}

function streamFailure(response, message) {
  return new ProviderError('provider_error', message, response.status);
}

function assembleStream(response) {
  const message = {};
  const choice = { message };
  const result = { choices: [choice] };
  const content = [];
  let eventType = '';
  let data = [];

  function addLine(line) {
    if (line !== '') {
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') eventType = value;
      if (field === 'data') data.push(value);
      return false;
    }

    const type = eventType;
    const payload = data.join('\n');
    eventType = '';
    data = [];
    if (type === 'error') throw streamFailure(response, 'Upstream reported a stream error');
    if (payload === '' || type === 'ping' || type === 'heartbeat') return false;
    if (payload === '[DONE]') return true;

    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw streamFailure(response, 'Upstream returned an invalid stream event');
    }
    if (!isObject(chunk) || (chunk.choices !== undefined && !Array.isArray(chunk.choices))) {
      throw streamFailure(response, 'Upstream returned an invalid stream event');
    }
    if (Object.hasOwn(chunk, 'error')) throw streamFailure(response, 'Upstream reported a stream error');
    if (typeof chunk.model === 'string' && chunk.model) result.model = chunk.model;
    if (validUsage(chunk.usage)) result.usage = chunk.usage;

    const first = chunk.choices?.find(entry => entry?.index === 0);
    if (!first) return false;
    const { delta, finish_reason: reason } = first;
    if (typeof delta?.content === 'string') {
      content.push(delta.content);
    }
    if (typeof delta?.refusal === 'string' && delta.refusal) message.refusal = delta.refusal;
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) message.tool_calls = delta.tool_calls;
    if (typeof reason === 'string' && reason) choice.finish_reason = reason;
    return false;
  }

  return {
    addLine,
    result() {
      if (!choice.finish_reason) throw streamFailure(response, 'Upstream returned an incomplete stream');
      if (content.length) message.content = content.join('');
      return result;
    },
  };
}

export async function readStream(response, signal, maxBytes = MAX_STREAM_BYTES) {
  if (!response.body) throw streamFailure(response, 'Upstream returned no stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const assembly = assembleStream(response);
  const line = [];
  let bytes = 0;
  let skipLF = false;
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        // A transport failure can stand in for EOF. Aborts and parser failures cannot.
        signal.throwIfAborted();
        break;
      }
      signal.throwIfAborted();
      if (chunk.done) break;

      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw streamFailure(response, 'Upstream stream exceeded the size limit');
      const text = decoder.decode(chunk.value, { stream: true });
      let offset = 0;
      for (const match of text.matchAll(/[\r\n]/g)) {
        const index = match.index;
        if (skipLF && index === offset && match[0] === '\n') {
          skipLF = false;
          offset = index + 1;
          continue;
        }
        if (index > offset) line.push(text.slice(offset, index));
        if (assembly.addLine(line.join(''))) return assembly.result();
        line.length = 0;
        skipLF = match[0] === '\r';
        offset = index + 1;
      }
      if (offset < text.length) {
        line.push(text.slice(offset));
        skipLF = false;
      }
    }
    // An event without a terminating blank line does not dispatch.
    return assembly.result();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readJson(response, signal) {
  try {
    return await response.json();
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export async function fetchUpstream(endpoint, resource, signal, options = {}) {
  const headers = { ...options.headers };
  if (endpoint.api_key) headers.Authorization = `Bearer ${endpoint.api_key}`;
  try {
    return await fetch(`${endpoint.base_url}/${resource}`, {
      ...options, headers, redirect: 'manual', signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new ProviderError('provider_unreachable');
  }
}

function upstreamFailure(status) {
  const code = statusCodes[status] ?? 'provider_error';
  let message;
  if (status >= 300 && status < 400) message = 'Upstream redirect was rejected';
  if (status === 404) message = 'Upstream model or path was not found. Check the endpoint and model configuration';
  return new ProviderError(code, message, status);
}

export async function inferUpstream(endpoint, body, signal, observation) {
  const response = await fetchUpstream(endpoint, 'chat/completions', signal, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const { status } = response;
  observation.status = status;
  if (status === 429) {
    const { error } = await readJson(response, signal) ?? {};
    if (quotaCodes.has(error?.code) || quotaCodes.has(error?.type)) {
      throw new ProviderError('quota_exceeded', undefined, status);
    }
    const retryAfter = response.headers.get('Retry-After');
    throw new ProviderError('rate_limited', undefined, status, /^\d+$/.test(retryAfter ?? '') ? retryAfter : undefined);
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw upstreamFailure(status);
  }
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (body.stream && contentType === 'text/event-stream') {
    return resultFrom(await readStream(response, signal), body.model, status);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    signal.throwIfAborted();
    throw new ProviderError('provider_error', 'Upstream returned invalid JSON', status);
  }
  return resultFrom(data, body.model, status);
}
