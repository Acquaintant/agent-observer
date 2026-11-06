/**
 * @agent-observer/storage-sqlite — SQLite implementation of the storage interfaces
 * (node:sqlite + Kysely; design.md §5.2, architecture.md §3.5).
 */
import {
  DerivedResetBlockedError,
  type MigrateOptions,
  type Storage,
} from '@agent-observer/storage';
import { Kysely } from 'kysely';
import { SqliteBlobStore } from './blob-store';
import { openDatabase } from './connection';
import {
  assertDerivedCurrent,
  DERIVED_SCHEMA_VERSION,
  derivedState,
  ensureDerivedCurrent,
} from './derived-reset';
import { nodeSqliteDialect } from './dialect';
import { SqliteIngestRepository, writeTx } from './ingest-repo';
import { assertSupported, migrateToLatest, SCHEMA_VERSION, schemaVersion } from './migrations';
import { SqliteQueryRepository } from './query-repo';
import type { Database } from './schema';
import { optimizeIsPending, optimizePending } from './search';

export { APPLICATION_ID } from './connection';
export {
  DERIVED_SCHEMA_VERSION,
  DERIVED_VERSION_KEY,
  STORE_ID_KEY,
} from './derived-reset';
export { SCHEMA_VERSION } from './migrations';

export interface SqliteStorageOptions {
  /** Database path, or ':memory:'. Default `~/.agent-observer/observer.db`. */
  path: string;
  /**
   * Read-only connection (the HTTP server's). `migrate()` then only checks that the schema is
   * current and never writes.
   */
  readOnly?: boolean;
  /** Clock for timestamps written by the store (tests). */
  now?: () => number;
}

class SqliteStorage implements Storage {
  readonly ingest: SqliteIngestRepository;
  readonly query: SqliteQueryRepository;
  readonly blobs: SqliteBlobStore;
  readonly #db: Kysely<Database>;
  readonly #readOnly: boolean;
  readonly #now: () => number;
  #closed = false;

  constructor(db: Kysely<Database>, readOnly: boolean, now: () => number) {
    this.#db = db;
    this.#readOnly = readOnly;
    this.#now = now;
    this.ingest = new SqliteIngestRepository(db, now);
    this.query = new SqliteQueryRepository(db);
    this.blobs = new SqliteBlobStore(db, now);
  }

  async migrate(options: MigrateOptions = {}): Promise<void> {
    if (this.#readOnly) {
      const v = await schemaVersion(this.#db as Kysely<unknown>);
      assertSupported(v);
      if (v < SCHEMA_VERSION) {
        throw new Error(`database schema is at version ${v}; run the ingest process to migrate it`);
      }
      const d = await derivedState(this.#db);
      assertDerivedCurrent(d);
      if (d.version < DERIVED_SCHEMA_VERSION) {
        const lost = await this.ingest.derivedResetLoss();
        if (lost.length > 0) throw new DerivedResetBlockedError(lost);
        throw new Error(
          `derived schema is at version ${d.version}; run the ingest process to rebuild it`,
        );
      }
      return;
    }
    await migrateToLatest(this.#db as Kysely<unknown>, this.#now);
    // An incompatible derived layer is dropped here and re-imported by the worker (§5.4 step 6).
    await ensureDerivedCurrent(
      this.#db,
      () => this.ingest.derivedResetLoss(),
      options.resetDerived ?? 'auto',
    );
    // A prune interrupted before its index merge (design.md §5.6): merge now. Every writer
    // (serve, `ingest --once`, `prune`, `rebuild`) migrates first.
    if (await optimizeIsPending(this.#db)) await writeTx(this.#db, optimizePending);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#db.destroy();
  }
}

/**
 * Opens (creating when needed) the database. Refuses databases created by other programs and
 * databases with a newer schema (`SchemaMismatchError`) without modifying them.
 */
export async function createSqliteStorage(options: SqliteStorageOptions): Promise<Storage> {
  const raw = openDatabase({ path: options.path, ...(options.readOnly ? { readOnly: true } : {}) });
  const db = new Kysely<Database>({ dialect: nodeSqliteDialect(raw) });
  try {
    // Refuse a newer schema at open time, before anything could write to it.
    assertSupported(await schemaVersion(db as Kysely<unknown>));
  } catch (e) {
    await db.destroy();
    throw e;
  }
  return new SqliteStorage(db, options.readOnly === true, options.now ?? Date.now);
}
