#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, closeSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, DATA_DIR, collectProfiles, isObject, readConfig, validateProfile } from '../src/lib/config.js';

function updateConfig(config, values) {
  if (!isObject(config) || !Array.isArray(config.profiles) || !isObject(values)) {
    throw new Error('Expected configuration and input objects');
  }
  const profiles = [...config.profiles];
  const index = profiles.findIndex(profile => profile?.name === values.MODEL_PROVIDER_PROFILE);
  const profile = {
    ...profiles[index],
    name: values.MODEL_PROVIDER_PROFILE,
    base_url: values.MODEL_PROVIDER_BASE_URL,
    model: values.MODEL_PROVIDER_MODEL,
    vision: values.MODEL_PROVIDER_VISION,
  };
  if (profile.vision === 'true') profile.vision = true;
  if (profile.vision === 'false') profile.vision = false;
  if (values.MODEL_PROVIDER_API_KEY !== undefined && values.MODEL_PROVIDER_API_KEY !== '') {
    profile.api_key = values.MODEL_PROVIDER_API_KEY;
  }
  const { base_url } = validateProfile(profile);
  profile.base_url = base_url;
  if (index === -1) profiles.push(profile);
  else profiles[index] = profile;
  const updated = { ...config, profiles };
  if (updated.enabled !== undefined && typeof updated.enabled !== 'boolean') {
    throw new Error('Configuration enabled must be boolean');
  }
  collectProfiles(updated, message => { throw new Error(message); });
  return updated;
}

function prepareDirectory() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if ((statSync(DATA_DIR).mode & 0o077) !== 0) {
    chmodSync(DATA_DIR, 0o700);
    console.info('[configure] Restricted the component directory to mode 0700');
  }
}

function writeConfig(config) {
  const temporary = join(DATA_DIR, `config.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(config, null, 2) + '\n');
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, CONFIG_PATH);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const values = JSON.parse(input);
  if (isObject(values) && Object.keys(values).length === 0) {
    prepareDirectory();
  } else {
    const config = updateConfig(readConfig(), values);
    prepareDirectory();
    writeConfig(config);
    console.info('[configure] Saved provider configuration');
  }
} catch {
  console.error('[configure] Could not save provider configuration. Check the profile values and file permissions.');
  process.exitCode = 1;
}
