#!/usr/bin/env node
import { addEndpoint } from '../src/lib/admin.js';
import { isObject, prepareDirectory } from '../src/lib/config.js';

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
} catch {
  console.error('[configure] Could not save provider configuration. Check the endpoint values and file permissions.');
  process.exitCode = 1;
}
