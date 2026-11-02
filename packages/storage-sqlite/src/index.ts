/**
 * @agent-observer/storage-sqlite — SQLite implementation of the storage interfaces
 * (node:sqlite + Kysely; design.md §5.2, architecture.md §3.5).
 *
 * M0: package skeleton only; `createSqliteStorage` is implemented in M1 and must pass
 * `runStorageContract` from `@agent-observer/storage/contract`.
 */
import type { Storage } from '@agent-observer/storage';

export interface SqliteStorageOptions {
  /** Database path, or ':memory:'. Default `~/.agent-observer/observer.db`. */
  path: string;
}

export function createSqliteStorage(_options: SqliteStorageOptions): Promise<Storage> {
  return Promise.reject(new Error('@agent-observer/storage-sqlite is not implemented yet (M1)'));
}
