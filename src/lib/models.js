import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, isObject, validateUpstream, writeConfig } from './config.js';
import { fetchUpstream } from './upstream.js';

const CACHE_PATH = join(DATA_DIR, 'models-cache.json');
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 5000;

export function validModelId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 200 && !/[^\x21-\x7e]/.test(id);
}

export async function fetchModels(endpoint, timeoutMs = 10_000) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchUpstream(validateUpstream(endpoint), 'models', signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 405) {
        throw new Error('Upstream does not expose /models. Use --unlisted when enabling a known model.');
      }
      if (response.status >= 300 && response.status < 400) {
        throw new Error('Upstream redirect was rejected');
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(`Upstream rejected the API key (HTTP ${response.status})`);
      }
      throw new Error(`Failed to fetch upstream model list (HTTP ${response.status})`);
    }

    const chunks = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error('Upstream model list exceeds 4 MiB');
        chunks.push(chunk);
      }
    }
    signal.throwIfAborted();

    let document;
    try {
      document = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      throw new Error('Upstream returned invalid JSON for /models');
    }
    if (!Array.isArray(document?.data)) throw new Error('Upstream model list must contain a data array');

    let skipped = 0;
    const ids = new Set();
    for (const entry of document.data) {
      if (validModelId(entry?.id)) ids.add(entry.id);
      else skipped++;
    }
    const models = Array.from(ids).sort();
    return {
      models: models.slice(0, MAX_MODELS),
      skipped,
      truncated: Math.max(0, models.length - MAX_MODELS),
    };
  } catch (error) {
    if (signal.aborted) throw new Error('Upstream model list request timed out');
    if (error instanceof TypeError) throw new Error('Could not read upstream model list');
    throw error;
  }
}

export function readModelCache() {
  try {
    const value = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
    if (isObject(value)) return new Map(Object.entries(value));
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw new Error('Could not read the model cache');
  }
  return new Map();
}

export function writeModelCache(cache) {
  writeConfig(Object.fromEntries(cache), CACHE_PATH);
}

export function getCachedModels(cache, endpoint) {
  const entry = cache.get(endpoint.id);
  if (endpoint.rev && entry?.rev === endpoint.rev && Array.isArray(entry.models)
    && entry.models.every(validModelId)) return entry;
  return null;
}
