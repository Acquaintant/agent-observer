/**
 * Opening the database (design.md §5.2): 0600 file mode, one-time PRAGMAs on creation,
 * per-connection PRAGMAs, and the `application_id` guard. A database that was not created by
 * agent-observer is refused without being modified (architecture.md §7).
 */
import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SchemaMismatchError } from '@agent-observer/storage';

/** 'AOBS' */
export const APPLICATION_ID = 0x414f4253;

export interface OpenOptions {
  path: string;
  readOnly?: boolean;
}

function pragmaValue(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return row ? Object.values(row)[0] : undefined;
}

function isMemory(path: string): boolean {
  return path === ':memory:' || path === '';
}

export function openDatabase(opts: OpenOptions): DatabaseSync {
  const { path } = opts;
  const memory = isMemory(path);
  if (!memory && !opts.readOnly && !existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Create the file ourselves so it never exists with a wider mode (design.md §5.2).
    closeSync(openSync(path, 'wx', 0o600));
  }
  const db = new DatabaseSync(path, {
    readOnly: opts.readOnly === true,
    enableForeignKeyConstraints: true,
  });
  try {
    const appId = Number(pragmaValue(db, 'application_id') ?? 0);
    const tables = Number(
      (
        db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get() as {
          n: number;
        }
      ).n,
    );
    if (appId !== APPLICATION_ID && (appId !== 0 || tables > 0)) {
      throw new SchemaMismatchError(
        `${path} is not an agent-observer database (application_id ${appId}); refusing to open it`,
        null,
        0,
      );
    }
    if (appId === 0 && !opts.readOnly) {
      // Brand-new database: settings that only take effect before the first table exists.
      db.exec('PRAGMA page_size = 8192');
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    }
    if (!memory && !opts.readOnly) db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA temp_store = MEMORY');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** File mode bits of the database file (tests). */
export function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}
