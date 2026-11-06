/**
 * M5.1: placeholder session rows (written for a session a subagent references before, or
 * without, its own file) are now created `source_missing`. Rows created `ended` by older builds
 * — including one a `rebuild --reset-derived` left when it was killed before it set the lost
 * sessions' status — are repaired here: a row no importer has written (adapter_version 0) and
 * no file links to has no source (design.md §5.4 step 6).
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const stubStatus: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`UPDATE sessions SET status = 'source_missing', revision = revision + 1
      WHERE status = 'ended' AND adapter_version = 0
        AND NOT EXISTS (SELECT 1 FROM session_files sf WHERE sf.session_id = sessions.id)`.execute(
      db,
    );
  },
};
