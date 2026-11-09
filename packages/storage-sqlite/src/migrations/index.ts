/**
 * Schema migrations (design.md §5.2). Kysely `Migration` objects applied by a small runner that
 * records them in `schema_migrations` (the table docs/schema.sql defines), each in its own
 * transaction. A database whose recorded version is newer than `SCHEMA_VERSION` is refused
 * without being modified.
 */
import { SchemaMismatchError } from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';
import { archive } from './0001_archive';
import { derived } from './0002_derived';
import { search } from './0003_search';
import { ctime } from './0004_ctime';
import { contextItems } from './0005_context_items';
import { toolExtra } from './0006_tool_extra';
import { searchBackfill } from './0007_search_backfill';
import { blobRefIndexes } from './0008_blob_ref_indexes';
import { searchCompact } from './0009_search_compact';
import { searchBodies } from './0010_search_bodies';
import { fkIndexes } from './0011_fk_indexes';
import { stubStatus } from './0012_stub_status';
import { sourceOrigin } from './0013_source_origin';
import { rawBodies } from './0014_raw_bodies';

export interface NamedMigration {
  version: number;
  name: string;
  migration: Migration;
}

export const MIGRATIONS: readonly NamedMigration[] = [
  { version: 1, name: '0001_archive', migration: archive },
  { version: 2, name: '0002_derived', migration: derived },
  { version: 3, name: '0003_search', migration: search },
  { version: 4, name: '0004_ctime', migration: ctime },
  { version: 5, name: '0005_context_items', migration: contextItems },
  { version: 6, name: '0006_tool_extra', migration: toolExtra },
  { version: 7, name: '0007_search_backfill', migration: searchBackfill },
  { version: 8, name: '0008_blob_ref_indexes', migration: blobRefIndexes },
  { version: 9, name: '0009_search_compact', migration: searchCompact },
  { version: 10, name: '0010_search_bodies', migration: searchBodies },
  { version: 11, name: '0011_fk_indexes', migration: fkIndexes },
  { version: 12, name: '0012_stub_status', migration: stubStatus },
  { version: 13, name: '0013_source_origin', migration: sourceOrigin },
  { version: 14, name: '0014_raw_bodies', migration: rawBodies },
];

export const SCHEMA_VERSION: number = MIGRATIONS.length;

/** Highest applied version, or 0 for an empty database. */
export async function schemaVersion(db: Kysely<unknown>): Promise<number> {
  const t = await sql<{ n: number }>`
    SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'`.execute(
    db,
  );
  if (Number(t.rows[0]?.n ?? 0) === 0) return 0;
  const r = await sql<{
    v: number | null;
  }>`SELECT max(version) AS v FROM schema_migrations`.execute(db);
  return Number(r.rows[0]?.v ?? 0);
}

export function assertSupported(found: number): void {
  if (found > SCHEMA_VERSION) {
    throw new SchemaMismatchError(
      `database schema version ${found} is newer than this program supports (${SCHEMA_VERSION}); upgrade agent-observer`,
      found,
      SCHEMA_VERSION,
    );
  }
}

/**
 * Applies pending migrations. Idempotent. The version check and the migrations run in one
 * `BEGIN IMMEDIATE` transaction (design.md §5.2), so two processes cannot migrate concurrently
 * and a failure leaves the database unchanged.
 */
export async function migrateToLatest(
  db: Kysely<unknown>,
  now: () => number = Date.now,
): Promise<void> {
  await db.connection().execute(async (conn) => {
    if (await isCurrent(conn)) return;
    await sql`BEGIN IMMEDIATE`.execute(conn);
    try {
      const found = await schemaVersion(conn);
      assertSupported(found);
      for (const m of MIGRATIONS) {
        if (m.version <= found) continue;
        await m.migration.up(conn);
        await sql`INSERT INTO schema_migrations(version, name, applied_at)
                  VALUES (${m.version}, ${m.name}, ${now()})`.execute(conn);
      }
      await sql`COMMIT`.execute(conn);
    } catch (e) {
      await sql`ROLLBACK`.execute(conn);
      throw e;
    }
  });
}

/** Fast path without a write lock: already at the latest version (or newer → throws). */
async function isCurrent(db: Kysely<unknown>): Promise<boolean> {
  const v = await schemaVersion(db);
  assertSupported(v);
  return v === SCHEMA_VERSION;
}
