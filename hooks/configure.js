#!/usr/bin/env node
import { addEndpoint } from '../src/lib/admin.js';
import { isObject, prepareDirectory } from '../src/lib/config.js';

const knownErrors = new Map([
  ['Endpoint already exists', 'Endpoint already exists. Use endpoint update to change its settings.'],
  ['Endpoint ID must contain 1–32 lowercase letters, digits, or hyphens',
    'Endpoint ID must contain 1–32 lowercase letters, digits, or hyphens'],
  ['Invalid upstream URL', 'Invalid upstream URL'],
  ['Invalid API key', 'Invalid API key'],
  ['API keys require HTTPS or loopback HTTP', 'API keys require HTTPS or loopback HTTP'],
]);

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const values = JSON.parse(input);
  if (!isObject(values)) throw new Error('Expected configuration inputs');
  if (Object.keys(values).length === 0) {
    if (prepareDirectory()) console.info('[configure] Restricted the component directory to mode 0700');
  } else {
    const { MODEL_PROVIDER_ENDPOINT, MODEL_PROVIDER_BASE_URL, MODEL_PROVIDER_API_KEY } = values;
    const { refresh } = await addEndpoint(MODEL_PROVIDER_ENDPOINT, MODEL_PROVIDER_BASE_URL, MODEL_PROVIDER_API_KEY === ''
      ? undefined : MODEL_PROVIDER_API_KEY);
    console.info('[configure] Saved upstream endpoint. Use models list and models enable to expose models.');
    if (!refresh.ok) {
      console.warn(`[configure] ${refresh.error} Run models refresh to try again.`);
    } else {
      console.info(`[configure] Fetched ${refresh.count} models`);
    }
  }
} catch (error) {
  const message = knownErrors.get(error.message)
    ?? 'Could not save provider configuration. Check the endpoint values and file permissions.';
  console.error(`[configure] ${message}`);
  process.exitCode = 1;
}
