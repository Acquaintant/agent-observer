/**
 * Kysely dialect for Node's built-in `node:sqlite` (architecture.md §3.5). Kysely's SQLite
 * dialect drives a synchronous better-sqlite3-style handle; this adapts `DatabaseSync` to that
 * shape, so Kysely's own SQLite query compiler, adapter and introspector are reused unchanged.
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { type SqliteDatabase, SqliteDialect, type SqliteStatement } from 'kysely';

function bind(params: ReadonlyArray<unknown>): SQLInputValue[] {
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p as SQLInputValue;
  });
}

const STEPWISE = /^\s*PRAGMA\s+(?:\w+\.)?incremental_vacuum\b/i;

class NodeSqliteStatement implements SqliteStatement {
  readonly reader: boolean;
  readonly #stmt: StatementSync;

  constructor(stmt: StatementSync, sql: string) {
    this.#stmt = stmt;
    // `PRAGMA incremental_vacuum` reports no columns but does one page per step: `run()` steps
    // once, `all()` steps to the end, so it is executed as a reader.
    this.reader = stmt.columns().length > 0 || STEPWISE.test(sql);
  }

  all(parameters: ReadonlyArray<unknown>): unknown[] {
    return this.#stmt.all(...bind(parameters));
  }

  run(parameters: ReadonlyArray<unknown>): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  } {
    const r = this.#stmt.run(...bind(parameters));
    return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
  }

  iterate(parameters: ReadonlyArray<unknown>): IterableIterator<unknown> {
    return this.#stmt.iterate(...bind(parameters)) as IterableIterator<unknown>;
  }
}

/** Wraps a `DatabaseSync` as Kysely's `SqliteDatabase`, caching prepared statements. */
export class NodeSqliteDatabase implements SqliteDatabase {
  readonly db: DatabaseSync;
  readonly #cache = new Map<string, NodeSqliteStatement>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  prepare(sql: string): SqliteStatement {
    let s = this.#cache.get(sql);
    if (!s) {
      s = new NodeSqliteStatement(this.db.prepare(sql), sql);
      if (this.#cache.size > 2000) this.#cache.clear();
      this.#cache.set(sql, s);
    }
    return s;
  }

  close(): void {
    this.#cache.clear();
    if (this.db.isOpen) this.db.close();
  }
}

export function nodeSqliteDialect(db: DatabaseSync): SqliteDialect {
  return new SqliteDialect({ database: new NodeSqliteDatabase(db) });
}
