/**
 * Manual import (design.md §5.4 step 8): `sources.origin` says where a source's files come
 * from — a configured root that is scanned (`root`, every existing row), or the per-agent
 * import source (`import`, root_path `import:<agent>`) whose files were named one by one with
 * `agent-observer import`. Scans keep imported files while their path exists, wherever it is.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const sourceOrigin: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`ALTER TABLE sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'root'
      CHECK (origin IN ('root', 'import'))`.execute(db);
  },
};
