import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { openSync } = fs;
fs.openSync = function (file, flags, mode) {
  if (typeof file === 'string' && /\/config\.[a-f0-9-]+\.tmp$/.test(file)) {
    process.stderr.write('Delayed configuration write\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return openSync(file, flags, mode);
};
syncBuiltinESMExports();
