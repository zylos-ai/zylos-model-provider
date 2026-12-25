#!/usr/bin/env node
import { BACKUP_PATH, CONFIG_PATH, migrateConfigFile } from '../src/lib/config.js';
import { withConfigLock } from '../src/lib/config-lock.js';

try {
  const migrated = await withConfigLock(() => migrateConfigFile());
  if (migrated) {
    for (const { from, to } of migrated.names) console.info(`${JSON.stringify(from)} → ${JSON.stringify(to)}`);
    for (const warning of migrated.skipped) console.warn(`Skipped ${warning}`);
    for (const { name, endpoint } of migrated.conflicts) {
      console.warn(`Capability conflict for ${JSON.stringify(name)} moved to endpoint ${endpoint}`);
    }
    console.info(`Rollback requires restoring ${BACKUP_PATH} to ${CONFIG_PATH} and reinstalling a 0.1.x version (0.1.0 or 0.1.1). Keep both files private.`);
  }
} catch {
  console.error('[post-upgrade] Could not migrate configuration. Check the configuration and backup file. The service can read valid legacy configuration in memory.');
  process.exitCode = 1;
}
