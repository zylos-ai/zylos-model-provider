import { randomUUID } from 'node:crypto';
import {
  convertLegacyConfig, isObject, migrateConfigFile, readConfig, splitModelId, validEndpointId, validateConfig, validateUpstream, writeConfig,
} from './config.js';
import { withConfigLock } from './config-lock.js';
import { fetchModels, getCachedModels, readModelCache, validModelId, writeModelCache } from './models.js';

function configuration() {
  const raw = readConfig();
  if (raw?.version === 2) {
    validateConfig(raw);
    return raw;
  }
  return convertLegacyConfig(raw).config;
}

function saveConfiguration(config) {
  validateForWrite(config);
  if (!migrateConfigFile(config)) writeConfig(config);
}

function findEndpoint(config, id) {
  const endpoint = config.endpoints.find(endpoint => endpoint?.id === id);
  if (!endpoint) throw new Error('Endpoint not found');
  return endpoint;
}

function checkEndpointId(id) {
  if (!validEndpointId(id)) throw new Error('Endpoint ID must contain 1–32 lowercase letters, digits, or hyphens');
}

function validateForWrite(config) {
  validateConfig(config, message => { throw new Error(message); });
}

async function refreshEndpoint(endpoint) {
  try {
    const result = await fetchModels(endpoint);
    const outcome = await withConfigLock(() => {
      const config = configuration();
      const current = config.endpoints.find(candidate => candidate?.id === endpoint.id);
      if (!current || current.rev !== endpoint.rev) {
        throw new Error('Endpoint changed during refresh. Run models refresh again.');
      }
      const cache = readModelCache();
      cache.set(endpoint.id, { rev: endpoint.rev, fetched_at: new Date().toISOString(), models: result.models });
      writeModelCache(cache);
      const listed = new Set(result.models);
      const unlistedEnabled = Object.entries(current.models)
        .filter(([id, model]) => model?.enabled === true && !listed.has(id))
        .map(([id]) => `${endpoint.id}/${id}`);
      return { id: endpoint.id, ok: true, count: result.models.length, skipped: result.skipped,
        truncated: result.truncated, unlisted_enabled: unlistedEnabled };
    });
    return outcome;
  } catch (error) {
    return { id: endpoint.id, ok: false, error: error.message };
  }
}

export async function addEndpoint(id, baseUrl, key) {
  checkEndpointId(id);
  const endpoint = { id, ...validateUpstream({ base_url: baseUrl, api_key: key }), rev: randomUUID(), models: {} };
  await withConfigLock(() => {
    const config = configuration();
    if (config.endpoints.some(candidate => candidate?.id === id)) throw new Error('Endpoint already exists');
    config.endpoints.push(endpoint);
    saveConfiguration(config);
  });
  return { id, refresh: await refreshEndpoint(endpoint) };
}

export async function updateEndpoint(id, { baseUrl, key, keepKey, clearKey }) {
  checkEndpointId(id);
  const endpoint = await withConfigLock(() => {
    const config = configuration();
    const current = findEndpoint(config, id);
    const parsed = validateUpstream({ base_url: baseUrl ?? current.base_url }).base_url;
    if (current.api_key && new URL(parsed).origin !== new URL(current.base_url).origin
      && key === undefined && !keepKey && !clearKey) {
      throw new Error('Changing origin requires --api-key-stdin, --keep-api-key, or --clear-api-key');
    }
    const apiKey = clearKey ? undefined : key ?? current.api_key;
    const upstream = validateUpstream({ base_url: parsed, api_key: apiKey });
    if (upstream.base_url === current.base_url && upstream.api_key === current.api_key) return null;
    Object.assign(current, upstream, { rev: randomUUID() });
    saveConfiguration(config);
    return current;
  });
  return { id, changed: endpoint !== null, ...(endpoint && { refresh: await refreshEndpoint(endpoint) }) };
}

export async function removeEndpoint(id) {
  checkEndpointId(id);
  return withConfigLock(() => {
    const config = configuration();
    const endpoint = findEndpoint(config, id);
    config.endpoints = config.endpoints.filter(candidate => candidate !== endpoint);
    saveConfiguration(config);
    const cache = readModelCache();
    if (cache.delete(id)) writeModelCache(cache);
    return { id, removed: true };
  });
}

export async function refreshModels(id) {
  if (id !== undefined) checkEndpointId(id);
  const endpoints = await withConfigLock(() => {
    const config = configuration();
    const selected = id === undefined ? config.endpoints : [findEndpoint(config, id)];
    validateForWrite(config);
    // Assign revisions to v2 files created before the cache was introduced.
    const unversioned = selected.filter(endpoint => !endpoint.rev);
    for (const endpoint of unversioned) endpoint.rev = randomUUID();
    if (unversioned.length) saveConfiguration(config);
    return selected;
  });
  const results = [];
  for (const endpoint of endpoints) results.push(await refreshEndpoint(endpoint));
  return results;
}

export function listEndpoints() {
  const { endpoints } = validateConfig(configuration());
  const cache = readModelCache();
  return Array.from(endpoints.values(), endpoint => {
    const cached = getCachedModels(cache, endpoint);
    return {
      id: endpoint.id, base_url: endpoint.base_url, has_api_key: Boolean(endpoint.api_key),
      cached_models: cached?.models.length ?? 0, fetched_at: cached?.fetched_at ?? null,
      enabled_models: Array.from(endpoint.models.values()).filter(model => model.enabled).length,
    };
  });
}

export function listModels(id, enabledOnly, search) {
  if (id !== undefined) checkEndpointId(id);
  const { endpoints } = validateConfig(configuration());
  if (id !== undefined && !endpoints.has(id)) throw new Error('Endpoint not found');
  const cache = readModelCache();
  const models = [];
  for (const endpoint of endpoints.values()) {
    if (id !== undefined && endpoint.id !== id) continue;
    const listed = new Set(getCachedModels(cache, endpoint)?.models);
    const candidates = new Set([...listed, ...endpoint.models.keys()]);
    for (const modelId of Array.from(candidates).sort()) {
      const qualified = `${endpoint.id}/${modelId}`;
      const model = endpoint.models.get(modelId);
      if (enabledOnly && !model?.enabled) continue;
      if (search && !qualified.toLowerCase().includes(search.toLowerCase())) continue;
      models.push({
        id: qualified, enabled: model?.enabled ?? false, vision: model?.vision ?? false,
        json_mode: model?.json_mode ?? false, stream: model?.stream ?? false,
        max_tokens_param: model?.max_tokens_param ?? 'max_tokens',
        reasoning_effort: model?.reasoning_effort,
        listed: listed.has(modelId),
      });
    }
  }
  return models;
}

export async function changeModel(command, name, values, { unlisted, clearReasoningEffort }) {
  if (clearReasoningEffort && values.reasoning_effort !== undefined) {
    throw new Error('Use either --reasoning-effort or --clear-reasoning-effort');
  }
  const [endpointId, modelId] = splitModelId(name);
  checkEndpointId(endpointId);
  return withConfigLock(() => {
    const config = configuration();
    const endpoint = findEndpoint(config, endpointId);
    if (!isObject(endpoint.models)) throw new Error('Invalid endpoint models');
    const existing = Object.hasOwn(endpoint.models, modelId);
    if (!existing && !validModelId(modelId)) {
      throw new Error('New model IDs must contain 1–200 visible ASCII characters');
    }
    if (command === 'disable' && !existing) throw new Error('Model not configured');
    const cached = getCachedModels(readModelCache(), endpoint);
    const listed = cached?.models.includes(modelId) ?? false;
    if (command === 'enable' && !listed && !unlisted) {
      throw new Error('Model is absent from the current list. Use --unlisted to enable a known model.');
    }
    const settings = { ...(existing ? endpoint.models[modelId] : {}), ...values };
    if (clearReasoningEffort) delete settings.reasoning_effort;
    if (command !== 'set') settings.enabled = command === 'enable';
    Object.defineProperty(endpoint.models, modelId, { value: settings, enumerable: true, configurable: true, writable: true });
    saveConfiguration(config);
    return { id: name, enabled: settings.enabled ?? false, listed };
  });
}
