/** Chooses the storage implementation from the config (v1: SQLite only). */
import type { Storage } from '@agent-observer/storage';
import { createSqliteStorage } from '@agent-observer/storage-sqlite';
import type { ResolvedConfig } from './config';

export async function openStorage(
  config: Pick<ResolvedConfig, 'dbPath'>,
  opts: { readOnly?: boolean } = {},
): Promise<Storage> {
  return createSqliteStorage({ path: config.dbPath, ...(opts.readOnly ? { readOnly: true } : {}) });
}

/** Creates or upgrades the schema with a short-lived write connection. */
export async function migrateStorage(config: Pick<ResolvedConfig, 'dbPath'>): Promise<void> {
  const s = await openStorage(config);
  try {
    await s.migrate();
  } finally {
    await s.close();
  }
}
