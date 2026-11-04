/**
 * M3 (Codex): `tool_calls.extra_*` keeps a call's structured execution detail (commands run,
 * exit codes, file changes / diffs) as JSON text, inline up to 2 KiB or as a preview plus blob
 * (design.md §5.3). Existing rows get NULL; nothing is rewritten. `extra_blob_id` has no
 * REFERENCES clause (an added column cannot be dropped again if it has one); the blob sweep
 * keeps referenced blobs through `BLOB_REFS` like every other blob column.
 */
import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

export const toolExtra: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await sql`ALTER TABLE tool_calls ADD COLUMN extra_preview TEXT`.execute(db);
    await sql`ALTER TABLE tool_calls ADD COLUMN extra_blob_id INTEGER`.execute(db);
    await sql`ALTER TABLE tool_calls ADD COLUMN extra_bytes INTEGER`.execute(db);
  },
};
