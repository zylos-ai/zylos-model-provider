import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectProfiles, isObject, readConfig } from './lib/config.js';
import { inferUpstream, ProviderError, remainingBudget, requestBody } from './lib/upstream.js';

const HOST = '127.0.0.1';
const PORT = 3111;
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;

function readRequest(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        chunks.length = 0;
        reject(new ProviderError('input_too_long'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('error', reject);
    req.once('end', () => {
      if (size > MAX_REQUEST_BYTES) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!isObject(body)) throw new ProviderError('invalid_request');
        resolveBody(body);
      } catch {
        reject(new ProviderError('invalid_request'));
      }
    });
  });
}

function send(res, status, body, headers) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createProvider(config) {
  const profiles = collectProfiles(config, message => console.warn(`[model-provider] ${message}`));
  const info = {
    protocol: 1,
    infer: { batch: true, profiles: Array.from(profiles.values(), ({ name, vision }) => ({ name, vision })) },
  };
  return createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/info') return send(res, 200, info);
    if (req.method !== 'POST' || req.url !== '/v1/infer') {
      return send(res, 404, { error: { code: 'invalid_request', message: 'Route not found', recoverable: false } });
    }

    const started = performance.now();
    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const observation = { profile: null, status: null, usage: null };
    let timer;
    try {
      const request = await readRequest(req);
      if (profiles.size === 0) throw new ProviderError('provider_not_configured');
      const profile = profiles.get(request.profile);
      if (!profile) throw new ProviderError('profile_not_found');
      observation.profile = profile.name;
      const body = requestBody(profile, request);
      const timeout = new AbortController();
      const budget = remainingBudget(request);
      timer = setTimeout(() => timeout.abort(new ProviderError('provider_timeout')), budget);
      const signal = AbortSignal.any([disconnect.signal, timeout.signal]);
      signal.throwIfAborted();
      const result = await inferUpstream(profile, body, signal, observation);
      observation.usage = result.usage;
      send(res, 200, result);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      const failure = error instanceof ProviderError ? error : new ProviderError('provider_error');
      const headers = {};
      if (failure.retryAfter !== undefined) headers['Retry-After'] = failure.retryAfter;
      if (failure.code === 'input_too_long' && !req.complete) headers.Connection = 'close';
      const { code, message, recoverable } = failure;
      send(res, failure.status, { error: { code, message, recoverable } }, headers);
    } finally {
      clearTimeout(timer);
      console.info('[model-provider]', JSON.stringify({ ...observation, duration_ms: Math.round(performance.now() - started) }));
    }
  });
}

function start() {
  let config;
  try {
    config = readConfig();
  } catch {
    console.warn('[model-provider] Could not read configuration');
    config = { profiles: [] };
  }
  if (config?.enabled === false) return;
  const server = createProvider(config);
  server.on('error', error => {
    console.error(`[model-provider] Could not listen on ${HOST}:${PORT} (${error.code ?? 'listen failed'})`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => console.info(`[model-provider] Listening on ${HOST}:${PORT}`));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) start();
