/** Adds `files.ctime_ms`, so a chmod-only change (e.g. a permission fix) retries a file. */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const ctime: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`ALTER TABLE files ADD COLUMN ctime_ms INTEGER`.execute(db);
  },
};
