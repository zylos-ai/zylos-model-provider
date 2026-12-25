#!/usr/bin/env node
import { parseArgs } from 'node:util';
import {
  addEndpoint, changeModel, listEndpoints, listModels, refreshModels, removeEndpoint, updateEndpoint,
} from '../src/lib/admin.js';

const modelOptions = {
  vision: 'string',
  'json-mode': 'string',
  stream: 'string',
  'max-tokens-param': 'string',
  'reasoning-effort': 'string',
  'clear-reasoning-effort': 'boolean',
};

const optionsByCommand = {
  'endpoint list': {},
  'endpoint add': { 'base-url': 'string', 'api-key-stdin': 'boolean' },
  'endpoint update': { 'base-url': 'string', 'api-key-stdin': 'boolean', 'keep-api-key': 'boolean', 'clear-api-key': 'boolean' },
  'endpoint remove': {},
  'models refresh': {},
  'models list': { enabled: 'boolean', search: 'string' },
  'models enable': { ...modelOptions, unlisted: 'boolean' },
  'models set': modelOptions,
  'models disable': {},
};

const usage = 'Usage: admin.js endpoint <list|add|update|remove> or models <refresh|list|enable|set|disable> [--json]';
const args = process.argv.slice(2);
const json = args.includes('--json');

async function readKey() {
  if (process.stdin.isTTY) throw new Error('--api-key-stdin needs a key piped to stdin');
  let key = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) key += chunk;
  return key.replace(/\r?\n$/, '');
}

function parseCapabilities(values) {
  const capabilities = {};
  for (const [option, field] of [['vision', 'vision'], ['json-mode', 'json_mode'], ['stream', 'stream']]) {
    if (values[option] !== undefined) {
      if (values[option] !== 'true' && values[option] !== 'false') throw new Error(`--${option} requires true or false`);
      capabilities[field] = values[option] === 'true';
    }
  }
  if (values['max-tokens-param'] !== undefined) capabilities.max_tokens_param = values['max-tokens-param'];
  if (values['reasoning-effort'] !== undefined) capabilities.reasoning_effort = values['reasoning-effort'];
  return capabilities;
}

async function run() {
  const [group, verb, ...rest] = args;
  const command = `${group} ${verb}`;
  if (!Object.hasOwn(optionsByCommand, command)) throw new Error(usage);
  const options = { json: { type: 'boolean' } };
  for (const [name, type] of Object.entries(optionsByCommand[command])) options[name] = { type };
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  } catch {
    // Argument-parser exceptions may contain the original command-line input.
    throw new Error('Invalid arguments. Pass keys through --api-key-stdin.');
  }
  const { values, positionals } = parsed;
  const [id] = positionals;
  const noId = command === 'endpoint list';
  const optionalId = command === 'models list' || command === 'models refresh';
  if (positionals.length > (noId ? 0 : 1) || (!noId && !optionalId && !id)) throw new Error(usage);

  switch (command) {
    case 'endpoint list': return listEndpoints();
    case 'endpoint add':
      return addEndpoint(id, values['base-url'], values['api-key-stdin'] ? await readKey() : undefined);
    case 'endpoint update': {
      const fromStdin = values['api-key-stdin'];
      const keepKey = values['keep-api-key'];
      const clearKey = values['clear-api-key'];
      if ([fromStdin, keepKey, clearKey].filter(Boolean).length > 1) {
        throw new Error('Select only one key option');
      }
      return updateEndpoint(id, {
        baseUrl: values['base-url'], key: fromStdin ? await readKey() : undefined, keepKey, clearKey,
      });
    }
    case 'endpoint remove': return removeEndpoint(id);
    case 'models refresh': return refreshModels(id);
    case 'models list': return listModels(id, values.enabled, values.search);
    default: return changeModel(verb, id, parseCapabilities(values), {
      unlisted: values.unlisted, clearReasoningEffort: values['clear-reasoning-effort'],
    });
  }
}

function printRefresh(result) {
  if (!result.ok) {
    console.log(`${result.id}: ${result.error}`);
    return;
  }
  console.log(`${result.id}: ${result.count} models fetched`);
  if (result.skipped) console.log(`  Invalid IDs skipped: ${result.skipped}`);
  if (result.truncated) console.log(`  Additional IDs omitted: ${result.truncated}`);
  for (const id of result.unlisted_enabled) console.log(`  ${JSON.stringify(id)} is enabled and absent from the upstream list`);
}

try {
  const result = await run();
  if (json) console.log(JSON.stringify(result));
  else if (result.refresh) printRefresh(result.refresh);
  else if (Array.isArray(result) && args[0] === 'models' && args[1] === 'refresh') {
    for (const item of result) printRefresh(item);
  } else if (Array.isArray(result)) console.table(result);
  else console.log(JSON.stringify(result));

  if (args[0] === 'models' && args[1] === 'refresh' && result.some(item => !item.ok)) process.exitCode = 1;
} catch (error) {
  if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
