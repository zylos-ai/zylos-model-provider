#!/usr/bin/env node
import { collectProfiles, isObject, prepareDirectory, readConfig, validateProfile, writeConfig } from '../src/lib/config.js';

function prepareConfigDirectory() {
  if (prepareDirectory()) console.info('[configure] Restricted the component directory to mode 0700');
}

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

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const values = JSON.parse(input);
  if (isObject(values) && Object.keys(values).length === 0) {
    prepareConfigDirectory();
  } else {
    const config = updateConfig(readConfig(), values);
    prepareConfigDirectory();
    writeConfig(config);
    console.info('[configure] Saved provider configuration');
  }
} catch {
  console.error('[configure] Could not save provider configuration. Check the profile values and file permissions.');
  process.exitCode = 1;
}
