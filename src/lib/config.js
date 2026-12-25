import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR = join(process.env.ZYLOS_DIR || join(homedir(), 'zylos'), 'components/model-provider');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');
export const BACKUP_PATH = join(DATA_DIR, 'config.v1.bak.json');
const emptyConfig = () => ({ version: 2, enabled: true, endpoints: [] });

function parseConfigJson(source, message) {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(message);
  }
}

export function readConfig() {
  let source;
  try {
    source = readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return emptyConfig();
  }
  return parseConfigJson(source, 'Configuration file is not valid JSON');
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonblank(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function validateProfile(profile) {
  if (!isObject(profile) || !nonblank(profile.name) || !nonblank(profile.model)) {
    throw new Error('Profile name and model are required');
  }
  if (typeof profile.vision !== 'boolean') throw new Error('Profile vision must be boolean');
  if (profile.json_mode !== undefined && typeof profile.json_mode !== 'boolean') {
    throw new Error('Profile json_mode must be boolean');
  }
  const maxTokensParam = validateMaxTokensParam(profile.max_tokens_param);
  return {
    ...profile,
    ...validateUpstream(profile),
    json_mode: profile.json_mode ?? false,
    max_tokens_param: maxTokensParam,
  };
}

function validateMaxTokensParam(value = 'max_tokens') {
  if (value !== 'max_tokens' && value !== 'max_completion_tokens') {
    throw new Error('Invalid max_tokens_param');
  }
  return value;
}

function validateReasoningEffort(value) {
  if (value !== undefined && (typeof value !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(value))) {
    throw new Error('Invalid reasoning_effort. Use 1–32 lowercase ASCII letters, digits, hyphens or underscores.');
  }
  return value;
}

export function validateUpstream({ base_url, api_key }) {
  if (!nonblank(base_url) || /[?#]/.test(base_url)) {
    throw new Error('Invalid upstream URL');
  }
  const url = URL.parse(base_url);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid upstream URL');
  }
  if (api_key !== undefined) {
    if (!nonblank(api_key) || /[^\x21-\x7e]/.test(api_key)) {
      throw new Error('Invalid API key');
    }
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (url.protocol !== 'https:' && !loopback) {
      throw new Error('API keys require HTTPS or loopback HTTP');
    }
  }
  return { base_url: url.href.replace(/\/+$/, ''), api_key };
}

export function collectProfiles(config, onInvalid = () => {}) {
  if (!isObject(config) || !Array.isArray(config.profiles)) {
    onInvalid('Configuration profiles must be an array');
    return new Map();
  }
  const profiles = new Map();
  for (const [index, entry] of config.profiles.entries()) {
    try {
      const profile = validateProfile(entry);
      if (profiles.has(profile.name)) throw new Error('Duplicate profile name');
      profiles.set(profile.name, profile);
    } catch (error) {
      onInvalid(`Profile ${index + 1}: ${error.message}`);
    }
  }
  return profiles;
}

export function validEndpointId(id) {
  return typeof id === 'string' && /^[a-z0-9-]{1,32}$/.test(id);
}

export function splitModelId(name) {
  if (typeof name !== 'string') return [];
  const separator = name.indexOf('/');
  if (separator < 1) return [];
  return [name.slice(0, separator), name.slice(separator + 1)];
}

function validateModel(model) {
  if (!isObject(model) || (model.enabled !== undefined && typeof model.enabled !== 'boolean')
    || (model.vision !== undefined && typeof model.vision !== 'boolean')
    || (model.json_mode !== undefined && typeof model.json_mode !== 'boolean')
    || (model.stream !== undefined && typeof model.stream !== 'boolean')) {
    throw new Error('Invalid model settings');
  }
  return {
    enabled: model.enabled ?? false,
    vision: model.vision ?? false,
    json_mode: model.json_mode ?? false,
    stream: model.stream ?? false,
    max_tokens_param: validateMaxTokensParam(model.max_tokens_param),
    reasoning_effort: validateReasoningEffort(model.reasoning_effort),
  };
}

export function validateConfig(config, onInvalid = () => {}) {
  if (!isObject(config) || config.version !== 2 || !Array.isArray(config.endpoints)
    || (config.enabled !== undefined && typeof config.enabled !== 'boolean')) {
    throw new Error('Invalid v2 configuration structure');
  }
  const endpoints = new Map();
  for (const [index, endpoint] of config.endpoints.entries()) {
    let upstream;
    try {
      if (!isObject(endpoint) || !validEndpointId(endpoint.id) || !isObject(endpoint.models)
        || (endpoint.rev !== undefined && !nonblank(endpoint.rev))) {
        throw new Error('Invalid endpoint settings');
      }
      if (endpoints.has(endpoint.id)) throw new Error('Duplicate endpoint ID');
      upstream = validateUpstream(endpoint);
    } catch (error) {
      onInvalid(`Endpoint ${index + 1}: ${error.message}`);
      continue;
    }

    const models = new Map();
    for (const [modelIndex, [id, model]] of Object.entries(endpoint.models).entries()) {
      try {
        if (!nonblank(id)) throw new Error('Invalid upstream model ID');
        models.set(id, validateModel(model));
      } catch (error) {
        onInvalid(`Endpoint ${index + 1}, model ${modelIndex + 1}: ${error.message}`);
      }
    }
    endpoints.set(endpoint.id, { id: endpoint.id, ...upstream, rev: endpoint.rev, models });
  }
  return { enabled: config.enabled !== false, endpoints };
}

function allocateEndpoint(baseUrl, apiKey, usedIds) {
  const stem = new URL(baseUrl).host.replace(/[^a-z0-9]/g, '-').slice(0, 29) || 'endpoint';
  let id = stem;
  for (let number = 2; usedIds.has(id); number++) {
    const suffix = `-${number}`;
    id = stem.slice(0, 32 - suffix.length) + suffix;
  }
  usedIds.add(id);
  return { id, base_url: baseUrl, api_key: apiKey, models: Object.create(null) };
}

function sameCapabilities(left, right) {
  return left.vision === right.vision && left.json_mode === right.json_mode
    && left.max_tokens_param === right.max_tokens_param;
}

export function convertLegacyConfig(config) {
  if (!isObject(config) || (config.version !== undefined && config.version !== 1)) {
    throw new Error('Invalid legacy configuration structure');
  }

  const skipped = [];
  const conflicts = [];
  const names = [];
  const converted = { version: 2, enabled: config.enabled !== false, endpoints: [] };
  const usedIds = new Set();
  const groups = new Map();
  const profiles = collectProfiles(config, message => skipped.push(message));
  for (const { name, model, base_url, api_key, vision, json_mode, max_tokens_param } of profiles.values()) {
    const capabilities = { enabled: true, vision, json_mode, max_tokens_param };
    const groupKey = JSON.stringify([base_url, api_key]);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    const group = groups.get(groupKey);
    // Keep other models on the primary endpoint and reuse an existing capability match.
    let endpoint = group.find(candidate => candidate.models[model] && sameCapabilities(candidate.models[model], capabilities));
    endpoint ??= group[0]?.models[model] ? undefined : group[0];
    if (!endpoint) {
      endpoint = allocateEndpoint(base_url, api_key, usedIds);
      if (group.length > 0) conflicts.push({ name, endpoint: endpoint.id });
      group.push(endpoint);
      converted.endpoints.push(endpoint);
    }
    endpoint.models[model] = capabilities;
    names.push({ from: name, to: `${endpoint.id}/${model}` });
  }
  return { config: converted, skipped, conflicts, names };
}

export function createConfigLoader(path = CONFIG_PATH, onInvalid = () => {}) {
  let snapshot = validateConfig(emptyConfig());
  let lastVersion;
  return () => {
    let fd;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') {
        lastVersion = undefined;
        snapshot = validateConfig(emptyConfig());
      } else {
        onInvalid('Could not open configuration');
      }
      return snapshot;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
      if (version === lastVersion) return snapshot;
      const raw = JSON.parse(readFileSync(fd, 'utf8'));
      if (raw?.version === 2) {
        snapshot = validateConfig(raw, onInvalid);
      } else {
        const converted = convertLegacyConfig(raw);
        for (const warning of converted.skipped) onInvalid(warning);
        snapshot = validateConfig(converted.config, onInvalid);
      }
      lastVersion = version;
    } catch {
      onInvalid('Could not read or validate configuration');
    } finally {
      closeSync(fd);
    }
    return snapshot;
  };
}

export function prepareDirectory() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if ((statSync(DATA_DIR).mode & 0o077) !== 0) {
    chmodSync(DATA_DIR, 0o700);
    return true;
  }
  return false;
}

export function writeConfig(config, path = CONFIG_PATH) {
  const temporary = join(DATA_DIR, `config.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config, null, 2) + '\n');
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

// Mutating callers hold the configuration lock across the read, backup and write.
export function migrateConfigFile(replacement) {
  let source;
  try {
    source = readFileSync(CONFIG_PATH);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const raw = parseConfigJson(source, 'Configuration file is not valid JSON');
  if (raw?.version === 2) return null;

  const converted = convertLegacyConfig(raw);
  prepareDirectory();
  let backupFd;
  try {
    backupFd = openSync(BACKUP_PATH, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const backup = lstatSync(BACKUP_PATH);
    if (!backup.isFile() || (backup.mode & 0o777) !== 0o600) {
      throw new Error('Existing configuration backup is not a private regular file');
    }
    const backupSource = readFileSync(BACKUP_PATH, 'utf8');
    convertLegacyConfig(parseConfigJson(backupSource, 'Configuration backup is not valid JSON'));
  }
  if (backupFd !== undefined) {
    try {
      try {
        writeFileSync(backupFd, source);
      } finally {
        closeSync(backupFd);
      }
    } catch (error) {
      unlinkSync(BACKUP_PATH);
      throw error;
    }
  }
  const target = replacement ?? converted.config;
  for (const endpoint of target.endpoints) endpoint.rev ??= randomUUID();
  writeConfig(target);
  return converted;
}
