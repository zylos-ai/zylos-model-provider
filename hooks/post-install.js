#!/usr/bin/env node
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../src/lib/config.js';

mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
if ((statSync(DATA_DIR).mode & 0o077) !== 0) {
  chmodSync(DATA_DIR, 0o700);
  console.info('[post-install] Restricted the component directory to mode 0700');
}
mkdirSync(join(DATA_DIR, 'logs'), { recursive: true, mode: 0o700 });
