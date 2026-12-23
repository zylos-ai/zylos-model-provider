import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DATA_DIR = join(process.env.ZYLOS_DIR || join(homedir(), 'zylos'), 'components/model-provider');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');

export function readConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { enabled: true, profiles: [] };
  }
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
  const maxTokensParam = profile.max_tokens_param === undefined ? 'max_tokens' : profile.max_tokens_param;
  if (maxTokensParam !== 'max_tokens' && maxTokensParam !== 'max_completion_tokens') {
    throw new Error('Invalid profile max_tokens_param');
  }
  if (!nonblank(profile.base_url) || /[?#]/.test(profile.base_url)) {
    throw new Error('Invalid upstream URL');
  }
  const url = URL.parse(profile.base_url);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid upstream URL');
  }
  if (profile.api_key !== undefined) {
    if (!nonblank(profile.api_key) || /[^\x21-\x7e]/.test(profile.api_key)) {
      throw new Error('Invalid profile API key');
    }
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (url.protocol !== 'https:' && !loopback) {
      throw new Error('API keys require HTTPS or loopback HTTP');
    }
  }
  return {
    ...profile,
    base_url: url.href.replace(/\/+$/, ''),
    json_mode: profile.json_mode ?? false,
    max_tokens_param: maxTokensParam,
  };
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
