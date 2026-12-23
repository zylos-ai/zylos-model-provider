import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { openSync } = fs;
fs.openSync = function (file, flags, mode) {
  const fd = openSync(file, flags, mode);
  if (typeof file === 'string' && /\/config\.[a-f0-9-]+\.tmp$/.test(file)) {
    console.info(`Temporary configuration mode: ${(fs.fstatSync(fd).mode & 0o777).toString(8)}`);
  }
  return fd;
};
syncBuiltinESMExports();
