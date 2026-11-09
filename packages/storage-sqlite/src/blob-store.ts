/** Content-addressed blobs in the `blobs` table (design.md §5.1, §5.3). */
import type { BlobRef, BlobStore } from '@agent-observer/storage';
import { NotFoundError } from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import { bytesToHex, decode, encode, hexToBytes, sha256 } from './codec';
import type { Database } from './schema';

/** Every column that references `blobs.id`; sweeping keeps blobs any of them points at. */
/** Every column that references a blob (`sweepUnreferenced` keeps what these point at). */
export const BLOB_REFS: ReadonlyArray<readonly [string, string]> = [
  ['content_blocks', 'blob_id'],
  ['tool_calls', 'input_blob_id'],
  ['tool_calls', 'output_blob_id'],
  ['tool_calls', 'extra_blob_id'],
  ['hook_runs', 'stdout_blob_id'],
  ['hook_runs', 'stderr_blob_id'],
  ['request_headers', 'system_blob_id'],
  ['request_headers', 'tools_blob_id'],
  ['raw_body_parts', 'blob_id'],
  ['raw_bodies', 'response_blob_id'],
  ['raw_bodies', 'prompt_blob_id'],
];

/** Inserts a blob unless it exists; returns its row id. */
export async function putBlob(
  db: Kysely<Database>,
  hash: Uint8Array,
  bytes: Uint8Array,
  mediaType: string,
  now: number,
): Promise<number> {
  const existing = await db
    .selectFrom('blobs')
    .select('id')
    .where('hash', '=', hash)
    .executeTakeFirst();
  if (existing) return existing.id;
  const { codec, data } = encode(bytes);
  const r = await db
    .insertInto('blobs')
    .values({ hash, codec, raw_len: bytes.length, media_type: mediaType, data, created_at: now })
    .returning('id')
    .executeTakeFirstOrThrow();
  return r.id;
}

export class SqliteBlobStore implements BlobStore {
  readonly #db: Kysely<Database>;
  readonly #now: () => number;

  constructor(db: Kysely<Database>, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  async put(bytes: Uint8Array, mediaType: string): Promise<BlobRef> {
    const hash = sha256(bytes);
    await putBlob(this.#db, hash, bytes, mediaType, this.#now());
    const row = await this.#db
      .selectFrom('blobs')
      .select(['raw_len', 'media_type'])
      .where('hash', '=', hash)
      .executeTakeFirstOrThrow();
    return { hash: bytesToHex(hash) as string, size: row.raw_len, mediaType: row.media_type };
  }

  async get(ref: BlobRef | string): Promise<Uint8Array> {
    const hex = typeof ref === 'string' ? ref : ref.hash;
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new NotFoundError('blob', hex);
    const row = await this.#db
      .selectFrom('blobs')
      .select(['codec', 'data'])
      .where('hash', '=', hexToBytes(hex))
      .executeTakeFirst();
    if (!row) throw new NotFoundError('blob', hex);
    return decode(row.codec, row.data);
  }

  async meta(hex: string): Promise<BlobRef | null> {
    if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
    const row = await this.#db
      .selectFrom('blobs')
      .select(['raw_len', 'media_type'])
      .where('hash', '=', hexToBytes(hex))
      .executeTakeFirst();
    return row ? { hash: hex.toLowerCase(), size: row.raw_len, mediaType: row.media_type } : null;
  }

  async sweepUnreferenced(): Promise<number> {
    return sweepUnreferencedBlobs(this.#db);
  }
}

/** Deletes blobs no row references; returns how many. */
export async function sweepUnreferencedBlobs(db: Kysely<Database>): Promise<number> {
  const used = BLOB_REFS.map(
    ([t, c]) => sql`SELECT ${sql.ref(c)} FROM ${sql.table(t)} WHERE ${sql.ref(c)} IS NOT NULL`,
  );
  const r = await sql`DELETE FROM blobs WHERE id NOT IN (${sql.join(used, sql` UNION `)})`.execute(
    db,
  );
  return Number(r.numAffectedRows ?? 0);
}
