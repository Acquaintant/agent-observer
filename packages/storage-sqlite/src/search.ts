/**
 * Full-text search (design.md §5.3, §6): the contentless FTS5 table `search_docs` (trigram
 * tokenizer, so CJK and code fragments match as substrings). One doc per searchable row:
 * rowid = `content_blocks.id` (prompts, assistant text, reasoning summaries, compaction
 * summaries, attachments, unrecognised records) or
 * `tool_calls.id + 2^40` (name, input summary, input, output preview), or
 * `raw_bodies.id + 2^41` (the prompt of a captured compaction call, design.md §4.4, while the body
 * is linked to its compaction; nothing else of the raw bodies is indexed).
 *
 * Docs are written in the same transaction as their rows (`indexBlocks` / `indexToolCalls` from
 * `commitBatch`) and deleted with them (truncate, rebuild, prune), so the index follows every
 * re-parse exactly. Bodies are built only from stored row data, so indexing a row again always
 * yields the same doc. `search_bodies` has a row per doc (its signature) and the doc's body when
 * that is not just the row's inline text (blob prefixes, cut inputs); the short-term LIKE scan, the
 * body check of index candidates and snippets all read that body (`docBody`), so every query
 * length sees the text the index was built from.
 */

import { createHash } from 'node:crypto';
import {
  ContentFlags,
  parseSearchCursor,
  redactValues,
  SEARCH_KIND_CODE,
  type SearchFilter,
  type SearchHit,
  type SearchHits,
  type SessionId,
  searchCursor,
} from '@agent-observer/model';
import { InvalidArgumentError } from '@agent-observer/storage';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { decode } from './codec';
import type { Database } from './schema';

type Db = Kysely<Database>;

/** Tool call doc rowids start here (block ids stay far below). */
export const TOOL_ROWID_BASE: number = 2 ** 40;
/** Compaction prompt doc rowids (`raw_bodies.id` + this) start here. */
export const PROMPT_ROWID_BASE: number = 2 ** 41;
/** Characters of a block's full text that are indexed. */
export const BLOCK_BODY_MAX: number = 16 * 1024;
/** Characters of a tool call's input that are indexed. */
export const TOOL_INPUT_MAX: number = 2048;
/** app_state key of the pending backfill (migration 0007). */
export const SEARCH_BACKFILL_KEY: string = 'search_backfill';
/** Learned account values (a JSON array; design.md §6). */
export const PRIVATE_VALUES_KEY = 'private_values';
/** Hash of the account-value set the index is masked with (never the values themselves). */
export const SEARCH_MASK_KEY: string = 'search_mask';

/** Set while a prune's deleted docs still await the index merge (`optimize`). */
export const SEARCH_OPTIMIZE_KEY: string = 'search_optimize';

/**
 * Merges the index (dropping the tombstones of deleted docs) and clears the pending flag. Run
 * after a prune and, should a crash have come in between, at the next start.
 */
/** True when a prune left the index merge pending (`SEARCH_OPTIMIZE_KEY`). */
export async function optimizeIsPending(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom('app_state')
    .select('key')
    .where('key', '=', SEARCH_OPTIMIZE_KEY)
    .executeTakeFirst();
  return row !== undefined;
}

/** Runs `optimizeIndex` if the merge is (still) pending. */
export async function optimizePending(db: Db): Promise<void> {
  if (await optimizeIsPending(db)) await optimizeIndex(db);
}

export async function optimizeIndex(db: Db): Promise<void> {
  await sql`INSERT INTO search_docs(search_docs) VALUES ('optimize')`.execute(db);
  await db.deleteFrom('app_state').where('key', '=', SEARCH_OPTIMIZE_KEY).execute();
}

/**
 * Every block kind but the ones a tool call doc already covers (tool_use, tool_result) and
 * images; inherited / replayed history (a forked thread's copy of its parent, a compaction's
 * replacement history), encrypted reasoning and `developer` messages (Codex's injected
 * permission / sandbox / instruction text, repeated every turn: about half of the Codex text)
 * are left out.
 */
const SKIP_KINDS = ['tool_use', 'tool_result', 'image'] as const;
const SKIP_FLAGS = ContentFlags.replayed | ContentFlags.encrypted;
const SKIP_ROLE = 'developer';

/** SQL predicate on `content_blocks` (alias `b`) for blocks that get a doc. */
export const INDEXED_BLOCK: RawBuilder<boolean> = sql<boolean>`(b.kind NOT IN (${sql.join([
  ...SKIP_KINDS,
])}) AND (b.flags & ${SKIP_FLAGS}) = 0 AND b.role != ${SKIP_ROLE})`;

interface BlockRow {
  id: number;
  kind: string;
  role: string;
  flags: number;
  text: string | null;
  blob_id: number | null;
}

interface ToolRow {
  id: number;
  status: string;
  name: string;
  input_summary: string | null;
  input_json: string | null;
  input_blob_id: number | null;
  output_preview: string | null;
  /** The session's status: a call still pending when its session has ended gets a doc too. */
  session_status: string;
}

function blockIndexed(r: BlockRow): boolean {
  return (
    !(SKIP_KINDS as readonly string[]).includes(r.kind) &&
    (r.flags & SKIP_FLAGS) === 0 &&
    r.role !== SKIP_ROLE
  );
}

/** Blob bytes by row id: the batch's own blobs first (`known`), else the database. */
export type BlobBytes = (id: number) => Promise<Uint8Array | null>;

/**
 * What writing docs needs: blob bytes, and the account values to mask (design.md §5.3, §6).
 * Bodies and index tokens come from the masked text, so a value is never in the index.
 */
export interface DocContext {
  blob: BlobBytes;
  mask: readonly string[];
}

/** Learned account values (app_state) plus `extra` (the server's, held in memory only). */
export async function maskValues(
  db: Db,
  extra: readonly string[] = [],
  more: readonly string[] = [],
): Promise<string[]> {
  const row = await db
    .selectFrom('app_state')
    .select('value')
    .where('key', '=', PRIVATE_VALUES_KEY)
    .executeTakeFirst();
  const set = new Set<string>(row ? (JSON.parse(row.value) as string[]) : []);
  for (const v of extra) set.add(v);
  for (const v of more) set.add(v);
  return [...set].filter((v) => v.length > 0).sort();
}

/** A doc context reading blobs from `db` (and `known`) and masking `mask`. */
export function docContext(
  db: Db,
  mask: readonly string[],
  known?: ReadonlyMap<number, Uint8Array>,
): DocContext {
  return { blob: blobReader(db, known), mask };
}

const masker = (mask: readonly string[]) => (text: string) =>
  mask.length > 0 ? redactValues(text, mask) : text;

export function blobReader(db: Db, known?: ReadonlyMap<number, Uint8Array>): BlobBytes {
  return async (id) => {
    const k = known?.get(id);
    if (k) return k;
    const r = await db
      .selectFrom('blobs')
      .select(['codec', 'data'])
      .where('id', '=', id)
      .executeTakeFirst();
    return r ? decode(r.codec, r.data) : null;
  };
}

const utf8 = new TextDecoder('utf-8', { fatal: false });

function textPrefix(bytes: Uint8Array, maxChars: number): string {
  // At most 4 bytes per character: decoding this prefix always covers `maxChars`.
  return utf8.decode(bytes.subarray(0, maxChars * 4)).slice(0, maxChars);
}

/**
 * A doc: its body, and whether that body must be stored (`search_bodies.body`). A body that is
 * exactly `DERIVED_BODY` of its row (inline text, no blob, nothing cut) is not stored again.
 */
interface Doc {
  body: string;
  stored: boolean;
}

async function blockDoc(r: BlockRow, ctx: DocContext): Promise<Doc | null> {
  if (!blockIndexed(r)) return null;
  const redact = masker(ctx.mask);
  const text = r.text ?? '';
  if (r.blob_id !== null) {
    const bytes = await ctx.blob(r.blob_id);
    const raw = bytes ? textPrefix(bytes, BLOCK_BODY_MAX) : text.slice(0, BLOCK_BODY_MAX);
    const body = redact(raw).trim();
    return body.length > 0 ? { body, stored: true } : null;
  }
  if (text.trim().length === 0) return null;
  const cut = text.length <= BLOCK_BODY_MAX ? text : text.slice(0, BLOCK_BODY_MAX);
  const body = redact(cut);
  // Stored unless it is exactly the row's text (nothing cut, nothing masked).
  return { body, stored: body !== text };
}

/** Final statuses: a call still pending then will not get a result any more. */
const ENDED = ['ended', 'source_missing', 'pruned'];

/**
 * A pending call gets its doc once its result (or end state) is known — one write per call — or
 * once its session has ended, so a call that never got a result is still findable.
 */
async function toolDoc(r: ToolRow, ctx: DocContext): Promise<Doc | null> {
  if (r.status === 'pending' && !ENDED.includes(r.session_status)) return null;
  const redact = masker(ctx.mask);
  const inline = r.input_json ?? '';
  let input = inline;
  let derived = true;
  if (inline === '' && r.input_blob_id !== null) {
    const bytes = await ctx.blob(r.input_blob_id);
    input = bytes ? textPrefix(bytes, TOOL_INPUT_MAX) : '';
    derived = false;
  } else if (inline.length > TOOL_INPUT_MAX) {
    input = inline.slice(0, TOOL_INPUT_MAX);
    derived = false;
  }
  // Each part is masked on its own, so a value cut at a part's cap is caught at its end.
  const raw = [r.name, r.input_summary ?? '', input, r.output_preview ?? ''];
  const parts = raw.map(redact);
  if (parts.some((x, i) => x !== raw[i])) derived = false;
  return { body: parts.join('\n'), stored: !derived };
}

/**
 * The compaction prompts of raw bodies `ids` (design.md §4.4): a doc while the body is linked to a
 * compaction as the call that produced its summary and has its prompt, none otherwise (a
 * compaction has one prompt doc however many calls it made). The body is always stored.
 */
export async function indexPrompts(db: Db, ids: readonly number[], ctx: DocContext): Promise<void> {
  const redact = masker(ctx.mask);
  for (const part of chunks(ids)) {
    const rows = await sql<{ id: number; blob: number | null }>`SELECT id,
        CASE WHEN compaction_seq IS NOT NULL AND link_session_id IS NOT NULL
              AND summary_call = 1
          THEN prompt_blob_id END AS blob
      FROM raw_bodies WHERE id IN (${sql.join(part)})`.execute(db);
    const docs: [number, Doc | null][] = [];
    for (const r of rows.rows) {
      const bytes = r.blob === null ? null : await ctx.blob(r.blob);
      const body = bytes ? redact(textPrefix(bytes, BLOCK_BODY_MAX)).trim() : '';
      docs.push([r.id + PROMPT_ROWID_BASE, body.length > 0 ? { body, stored: true } : null]);
    }
    await writeDocs(db, docs);
  }
}

/** Deletes the prompt docs of raw bodies `ids` (their links are about to go). */
export async function deletePromptDocs(db: Db, ids: readonly number[]): Promise<number> {
  let deleted = 0;
  for (const part of chunks(ids.map((id) => id + PROMPT_ROWID_BASE))) {
    const had = await sql<{ rowid: number }>`DELETE FROM search_bodies
      WHERE rowid IN (${sql.join(part)}) RETURNING rowid`.execute(db);
    const rowids = had.rows.map((r) => Number(r.rowid));
    if (rowids.length > 0)
      await sql`DELETE FROM search_docs WHERE rowid IN (${sql.join(rowids)})`.execute(db);
    deleted += rowids.length;
  }
  return deleted;
}

/**
 * The body of doc `g` (a `search_bodies` row): stored, or rebuilt from its row's inline columns
 * exactly as `blockDoc` / `toolDoc` build it.
 */
function docBody(g: string): RawBuilder<string> {
  const r = sql.ref(`${g}.rowid`);
  return sql<string>`coalesce(${sql.ref(`${g}.body`)}, CASE WHEN ${r} < ${TOOL_ROWID_BASE}
    THEN (SELECT b.text FROM content_blocks b WHERE b.id = ${r})
    ELSE (SELECT c.name || char(10) || coalesce(c.input_summary, '') || char(10)
            || coalesce(c.input_json, '') || char(10) || coalesce(c.output_preview, '')
          FROM tool_calls c WHERE c.id = ${r} - ${TOOL_ROWID_BASE}) END, '')`;
  // (Compaction prompt docs, from PROMPT_ROWID_BASE up, always have a stored body.)
}

/** 48-bit body signature (an INTEGER column): unchanged docs are not rewritten. */
function sigOf(body: string): number {
  return createHash('sha1').update(body).digest().readUIntBE(0, 6);
}

/** Case folding for the body check: lower case, final sigma as sigma (as the index folds it). */
export function foldCase(text: string): string {
  return text.toLowerCase().replaceAll('ς', 'σ');
}

function chunks<T>(xs: readonly T[], n = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Rows per multi-row INSERT. */
const INSERT_ROWS = 100;

/**
 * Writes docs (`null` = no doc). Every doc has a `search_bodies` row with its signature, and its
 * body when that is not derivable from the row; a doc whose signature is unchanged is left as
 * is, the rest are (re)written with batched inserts, and docs that should not exist are deleted.
 */
async function writeDocs(db: Db, docs: readonly (readonly [number, Doc | null])[]): Promise<void> {
  if (docs.length === 0) return;
  const known = new Map<number, number>();
  for (const part of chunks(docs.map(([r]) => r))) {
    const rows = await sql<{ rowid: number; sig: number }>`SELECT rowid, sig FROM search_bodies
      WHERE rowid IN (${sql.join(part)})`.execute(db);
    for (const r of rows.rows) known.set(Number(r.rowid), Number(r.sig));
  }
  const drop: number[] = [];
  const put: [number, Doc, number][] = [];
  for (const [rowid, doc] of docs) {
    const had = known.get(rowid);
    if (doc === null) {
      if (had !== undefined) drop.push(rowid);
      continue;
    }
    // The signature covers whether the body is stored, so a switch is rewritten too.
    const sig = sigOf(`${doc.stored ? 's' : 'd'}${doc.body}`);
    if (had !== sig) put.push([rowid, doc, sig]);
  }
  for (const part of chunks(drop)) {
    await sql`DELETE FROM search_docs WHERE rowid IN (${sql.join(part)})`.execute(db);
    await sql`DELETE FROM search_bodies WHERE rowid IN (${sql.join(part)})`.execute(db);
  }
  for (const part of chunks(put, INSERT_ROWS)) {
    await sql`INSERT OR REPLACE INTO search_docs(rowid, body) VALUES ${sql.join(
      part.map(([r, d]) => sql`(${r}, ${d.body})`),
    )}`.execute(db);
    await sql`INSERT OR REPLACE INTO search_bodies(rowid, sig, body) VALUES ${sql.join(
      part.map(([r, d, g]) => sql`(${r}, ${g}, ${d.stored ? d.body : null})`),
    )}`.execute(db);
  }
}

async function blockRows(db: Db, ids: readonly number[]): Promise<BlockRow[]> {
  const out: BlockRow[] = [];
  for (const part of chunks([...new Set(ids)])) {
    out.push(
      ...(await db
        .selectFrom('content_blocks')
        .select(['id', 'kind', 'role', 'flags', 'text', 'blob_id'])
        .where('id', 'in', part)
        .execute()),
    );
  }
  return out;
}

async function toolRows(db: Db, ids: readonly number[]): Promise<ToolRow[]> {
  const out: ToolRow[] = [];
  for (const part of chunks([...new Set(ids)])) {
    out.push(
      ...(await db
        .selectFrom('tool_calls as c')
        .innerJoin('sessions as s', 's.id', 'c.session_id')
        .select([
          'c.id',
          'c.status',
          'c.name',
          'c.input_summary',
          'c.input_json',
          'c.input_blob_id',
          'c.output_preview',
          's.status as session_status',
        ])
        .where('c.id', 'in', part)
        .execute()),
    );
  }
  return out;
}

/** (Re)writes the docs of these content blocks; blocks that are not searchable lose theirs. */
export async function indexBlocks(db: Db, ids: readonly number[], ctx: DocContext): Promise<void> {
  const docs: [number, Doc | null][] = [];
  for (const r of await blockRows(db, ids)) docs.push([r.id, await blockDoc(r, ctx)]);
  await writeDocs(db, docs);
}

/** (Re)writes the docs of these tool calls. */
export async function indexToolCalls(
  db: Db,
  ids: readonly number[],
  ctx: DocContext,
): Promise<void> {
  const docs: [number, Doc | null][] = [];
  for (const r of await toolRows(db, ids))
    docs.push([r.id + TOOL_ROWID_BASE, await toolDoc(r, ctx)]);
  await writeDocs(db, docs);
}

/** Gives the calls still pending in these (now ended) sessions their docs. */
export async function indexEndedPending(
  db: Db,
  sessionIds: readonly string[],
  ctx: DocContext,
): Promise<void> {
  for (const part of chunks([...new Set(sessionIds)])) {
    const ids = await sql<{ id: number }>`SELECT c.id FROM tool_calls c
      JOIN sessions s ON s.id = c.session_id
      WHERE c.session_id IN (${sql.join(part)}) AND c.status = 'pending'
        AND s.status IN (${sql.join(ENDED)})
        AND NOT EXISTS (SELECT 1 FROM search_bodies g WHERE g.rowid = c.id + ${TOOL_ROWID_BASE})`.execute(
      db,
    );
    if (ids.rows.length > 0)
      await indexToolCalls(
        db,
        ids.rows.map((r) => r.id),
        ctx,
      );
  }
}

/**
 * Deletes the docs of the content blocks / tool calls matching `where` (SQL over the table with
 * no alias). Must run before the rows themselves are deleted.
 */
export async function deleteDocs(
  db: Db,
  table: 'content_blocks' | 'tool_calls',
  where: RawBuilder<unknown>,
): Promise<number> {
  const ids = await sql<{ id: number }>`SELECT id FROM ${sql.table(table)} WHERE ${where}`.execute(
    db,
  );
  const off = table === 'tool_calls' ? TOOL_ROWID_BASE : 0;
  let deleted = 0;
  for (const part of chunks(ids.rows.map((r) => r.id + off))) {
    // Only rows that have a doc (a stored body) touch the index.
    const had = await sql<{ rowid: number }>`DELETE FROM search_bodies
      WHERE rowid IN (${sql.join(part)}) RETURNING rowid`.execute(db);
    const rowids = had.rows.map((r) => Number(r.rowid));
    if (rowids.length > 0)
      await sql`DELETE FROM search_docs WHERE rowid IN (${sql.join(rowids)})`.execute(db);
    deleted += rowids.length;
  }
  return deleted;
}

interface BackfillState {
  block: number;
  blockMax: number;
  tool: number;
  toolMax: number;
}

/**
 * Indexes rows written before the index was maintained (ids up to the maxima recorded by
 * migration 0007), oldest first, `maxRows` per call; rows of pruned sessions are skipped.
 */
export async function backfill(
  db: Db,
  maxRows: number,
  mask: readonly string[],
): Promise<{ indexed: number; done: boolean }> {
  const row = await db
    .selectFrom('app_state')
    .select('value')
    .where('key', '=', SEARCH_BACKFILL_KEY)
    .executeTakeFirst();
  if (!row) return { indexed: 0, done: true };
  const st = JSON.parse(row.value) as BackfillState;
  const ctx = docContext(db, mask);
  let indexed = 0;
  let budget = Math.max(1, maxRows);
  if (st.block < st.blockMax) {
    const ids = await sql<{ id: number }>`SELECT b.id FROM content_blocks b
      JOIN sessions s ON s.id = b.session_id
      WHERE b.id > ${st.block} AND b.id <= ${st.blockMax} AND s.status != 'pruned'
        AND ${INDEXED_BLOCK}
      ORDER BY b.id LIMIT ${budget}`.execute(db);
    const list = ids.rows.map((r) => r.id);
    await indexBlocks(db, list, ctx);
    indexed += list.length;
    budget -= list.length;
    st.block = list.length < Math.max(1, maxRows) ? st.blockMax : (list.at(-1) ?? st.blockMax);
  }
  if (budget > 0 && st.block >= st.blockMax && st.tool < st.toolMax) {
    const ids = await sql<{ id: number }>`SELECT c.id FROM tool_calls c
      JOIN sessions s ON s.id = c.session_id
      WHERE c.id > ${st.tool} AND c.id <= ${st.toolMax} AND s.status != 'pruned'
      ORDER BY c.id LIMIT ${budget}`.execute(db);
    const list = ids.rows.map((r) => r.id);
    await indexToolCalls(db, list, ctx);
    indexed += list.length;
    st.tool = list.length < budget ? st.toolMax : (list.at(-1) ?? st.toolMax);
  }
  const done = st.block >= st.blockMax && st.tool >= st.toolMax;
  if (done) await db.deleteFrom('app_state').where('key', '=', SEARCH_BACKFILL_KEY).execute();
  else
    await db
      .updateTable('app_state')
      .set({ value: JSON.stringify(st) })
      .where('key', '=', SEARCH_BACKFILL_KEY)
      .execute();
  return { indexed, done };
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

/**
 * Whitespace-separated terms, or `"quoted phrases"`; every term must occur (as a substring,
 * case-insensitively).
 */
export function searchTerms(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/"([^"]+)"|(\S+)/gu)) {
    const t = (m[1] ?? m[2] ?? '').trim();
    if (t.length > 0) out.add(t);
  }
  return [...out].slice(0, 16);
}

/** Trigram matching needs three characters; shorter terms are checked on the doc body. */
function isLong(t: string): boolean {
  return [...t].length >= 3;
}

/** Trigrams looked up per term; the body check covers the rest. */
const GRAMS_PER_TERM = 24;

/**
 * The index has no positions (`detail = none`), so a term is looked up as the AND of its
 * trigrams (each a single token); hits are then checked on their bodies.
 */
function ftsExpr(terms: readonly string[]): string {
  const out = new Set<string>();
  for (const t of terms) {
    const cs = [...t];
    const grams: string[] = [];
    for (let i = 0; i + 3 <= cs.length; i++) grams.push(cs.slice(i, i + 3).join(''));
    const step = Math.max(1, grams.length / GRAMS_PER_TERM);
    for (let i = 0; i < grams.length && out.size < 256; i += step) {
      out.add(grams[Math.floor(i)] as string);
    }
    out.add(grams.at(-1) as string);
  }
  return [...out].map((g) => `"${g.replace(/"/g, '""')}"`).join(' AND ');
}

function likeOf(t: string): string {
  return `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const KIND_OF: Record<HitRow['k'], SearchHit['kind']> = {
  b: 'block',
  c: 'tool_call',
  p: 'compaction_prompt',
};
const ROWID_BASE: Record<HitRow['k'], number> = { b: 0, c: TOOL_ROWID_BASE, p: PROMPT_ROWID_BASE };

interface HitRow {
  k: 'b' | 'c' | 'p';
  rid: number;
  sid: string;
  seq: number;
  call_id: string | null;
  turn_seq: number | null;
  step_seq: number | null;
  at: number | null;
}

/** Text around the first occurrence of any term (case-insensitive), ~200 characters. */
export function snippetOf(body: string, terms: readonly string[]): string {
  const lower = body.toLowerCase();
  let at = -1;
  let len = 0;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) {
      at = i;
      len = t.length;
    }
  }
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  if (at < 0) return flat(body.slice(0, 200));
  const from = Math.max(0, at - 60);
  const to = Math.min(body.length, Math.max(at + len + 80, from + 200));
  return `${from > 0 ? '…' : ''}${flat(body.slice(from, to))}${to < body.length ? '…' : ''}`;
}

/** Candidate rows fetched per round when short terms are checked on the bodies. */
const FILTER_ROUND = 200;
/** Rounds per page: at most 25 × 200 candidates are checked before a short page is returned. */
const MAX_ROUNDS = 25;

export async function search(
  db: Db,
  text: string,
  filter: SearchFilter,
  limit: number,
  cursor: string | undefined,
): Promise<SearchHits> {
  const terms = searchTerms(text);
  if (terms.length === 0) return [];
  const after = cursor ? parseSearchCursor(cursor) : null;
  if (cursor && !after) throw new InvalidArgumentError(`invalid cursor: ${cursor}`);
  const long = terms.filter(isLong);
  let matched: RawBuilder<unknown>;
  if (long.length > 0) {
    matched = sql`SELECT rowid AS r FROM search_docs WHERE search_docs MATCH ${ftsExpr(long)}`;
  } else {
    // Only short terms (e.g. two CJK characters): no trigram to look up, so the stored doc
    // bodies (the same text the index holds) are scanned.
    const like = sql.join(
      terms.map((t) => sql`${docBody('g')} LIKE ${likeOf(t)} ESCAPE '\\'`),
      sql` AND `,
    );
    matched = sql`SELECT g.rowid AS r FROM search_bodies g WHERE ${like}`;
  }
  // Pruned sessions have no docs; the LIKE path over stored previews must skip them too (§5.6).
  const where: RawBuilder<unknown>[] = [sql`s.status != 'pruned'`];
  if (filter.agent) where.push(sql`s.agent = ${filter.agent}`);
  if (filter.cwd !== undefined) where.push(sql`s.cwd = ${filter.cwd}`);
  if (filter.status && filter.status.length > 0)
    where.push(sql`s.status IN (${sql.join(filter.status)})`);
  if (filter.sessionId)
    where.push(sql`(s.id = ${filter.sessionId} OR s.root_session_id = ${filter.sessionId})`);
  if (filter.kind) where.push(sql`h.k = ${SEARCH_KIND_CODE[filter.kind]}`);
  if (filter.from !== undefined) where.push(sql`coalesce(h.at, 0) >= ${filter.from}`);
  if (filter.to !== undefined) where.push(sql`coalesce(h.at, 0) <= ${filter.to}`);
  // Index candidates (trigram AND) are checked on their bodies for every term, in rounds, until
  // the page is full. With account values to mask, every candidate (LIKE ones too) is checked on
  // its masked body: a piece of a value, or a match spanning one, is no hit (design.md §6).
  const mask = filter.privateValues ?? [];
  const post = long.length > 0 || mask.length > 0;
  const out: SearchHits = [];
  let pos = after;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const cond = [...where];
    if (pos) {
      cond.push(
        sql`(coalesce(h.at, 0), h.sid, h.k, h.seq) < (${pos.at}, ${pos.sessionId}, ${
          SEARCH_KIND_CODE[pos.kind]
        }, ${pos.seq})`,
      );
    }
    const want = post ? FILTER_ROUND : limit;
    const rows = await sql<HitRow>`
      WITH m AS MATERIALIZED (${matched}),
      h AS (
        SELECT 'b' AS k, b.id AS rid, b.session_id AS sid, b.seq AS seq, NULL AS call_id,
               t.seq AS turn_seq, st.seq AS step_seq, coalesce(st.started_at, t.started_at) AS at
        FROM m CROSS JOIN content_blocks b ON b.id = m.r
        LEFT JOIN turns t ON t.id = b.turn_id
        LEFT JOIN steps st ON st.id = b.step_id
        WHERE m.r < ${TOOL_ROWID_BASE}
        UNION ALL
        SELECT 'c', c.id, c.session_id, c.seq, c.native_call_id, t.seq, st.seq,
               coalesce(c.started_at, st.started_at, t.started_at)
        FROM m CROSS JOIN tool_calls c ON c.id = m.r - ${TOOL_ROWID_BASE}
        JOIN turns t ON t.id = c.turn_id
        JOIN steps st ON st.id = c.step_id
        WHERE m.r >= ${TOOL_ROWID_BASE} AND m.r < ${PROMPT_ROWID_BASE}
        UNION ALL
        -- A compaction prompt: listed in the turn of the step after the compaction (else before).
        SELECT 'p', rb.id, k.session_id, k.seq, NULL,
               (SELECT t.seq FROM steps st JOIN turns t ON t.id = st.turn_id
                WHERE st.session_id = k.session_id
                  AND st.seq = coalesce(k.before_step_seq, k.after_step_seq)),
               NULL, coalesce(k.at, rb.at)
        FROM m CROSS JOIN raw_bodies rb ON rb.id = m.r - ${PROMPT_ROWID_BASE}
        JOIN compactions k ON k.session_id = rb.link_session_id AND k.seq = rb.compaction_seq
        WHERE m.r >= ${PROMPT_ROWID_BASE})
      SELECT h.* FROM h CROSS JOIN sessions s ON s.id = h.sid
      WHERE ${sql.join(cond, sql` AND `)}
      ORDER BY coalesce(h.at, 0) DESC, h.sid DESC, h.k DESC, h.seq DESC
      LIMIT ${want}`.execute(db);
    // The body check and snippets read the stored doc bodies (the text the index holds).
    const rowidOf = (r: HitRow) => r.rid + ROWID_BASE[r.k];
    const bodies = new Map<number, string>();
    for (const part of chunks(rows.rows.map(rowidOf))) {
      const got = await sql<{ rowid: number; body: string }>`SELECT g.rowid AS rowid,
        ${docBody('g')} AS body FROM search_bodies g WHERE g.rowid IN (${sql.join(part)})`.execute(
        db,
      );
      for (const g of got.rows) bodies.set(Number(g.rowid), g.body);
    }
    for (const r of rows.rows) {
      const kind = KIND_OF[r.k];
      const raw = bodies.get(rowidOf(r)) ?? '';
      const body = mask.length > 0 ? redactValues(raw, mask) : raw;
      if (post) {
        const lower = foldCase(body);
        if (!terms.every((t) => lower.includes(foldCase(t)))) continue;
      }
      out.push({
        sessionId: r.sid as SessionId,
        kind,
        ref: r.k === 'c' ? (r.call_id ?? '') : r.seq,
        ...(r.turn_seq !== null ? { turnSeq: r.turn_seq } : {}),
        ...(r.step_seq !== null ? { stepSeq: r.step_seq } : {}),
        snippet: snippetOf(body, terms),
        at: r.at,
        cursor: searchCursor(r.at, r.sid as SessionId, kind, r.seq),
      });
      if (out.length >= limit) return out;
    }
    const last = rows.rows.at(-1);
    if (!post || rows.rows.length < want || !last) return out;
    pos = {
      at: last.at ?? 0,
      sessionId: last.sid as SessionId,
      kind: KIND_OF[last.k],
      seq: last.seq,
    };
  }
  // The candidate budget ran out before the page filled: go on after the last one checked.
  if (pos) out.continueCursor = searchCursor(pos.at, pos.sessionId, pos.kind, pos.seq);
  return out;
}

/** Hash of a mask set (order and case do not matter). */
export function maskHash(mask: readonly string[]): string {
  const norm = [...new Set(mask.map((v) => v.toLowerCase()))].sort();
  return createHash('sha256').update(norm.join('\u0000')).digest('hex');
}

/**
 * Index probes for a value: the value, its e-mail local part and its first / last
 * `EDGE_PROBE` characters (cut-off pieces at the ends of previews). Only ≥ 3 characters have a
 * trigram.
 */
const EDGE_PROBE = 8;
function probesOf(v: string): string[] {
  const out = [v, v.slice(0, EDGE_PROBE), v.slice(-EDGE_PROBE)];
  const at = v.indexOf('@');
  if (at >= 6) out.push(v.slice(0, at));
  return [...new Set(out)].filter((p) => [...p].length >= 3);
}

/**
 * Remasking (design.md §5.3): after the account-value set changed (a learned value, the
 * server's extra values), docs written before the change may hold a new value unmasked. Each
 * call looks up candidates for every value in the index (rowid order, from `cursors`; held in
 * memory — after a crash it starts over, which is idempotent), keeps those whose body changes
 * under the full mask and rewrites them, `maxRows` candidates per call. Once every probe is
 * exhausted the set's hash is recorded and later calls are free.
 */
export async function remask(
  db: Db,
  mask: readonly string[],
  cursors: Map<string, number>,
  maxRows: number,
): Promise<{ indexed: number; done: boolean }> {
  const hash = maskHash(mask);
  const row = await db
    .selectFrom('app_state')
    .select('value')
    .where('key', '=', SEARCH_MASK_KEY)
    .executeTakeFirst();
  if (row?.value === hash) return { indexed: 0, done: true };
  const ctx = docContext(db, mask);
  const redact = masker(mask);
  let budget = Math.max(1, maxRows);
  let indexed = 0;
  for (const probe of [...new Set(mask.flatMap(probesOf))]) {
    const from = cursors.get(probe) ?? 0;
    if (from === Number.POSITIVE_INFINITY) continue;
    const hits = await sql<{ r: number }>`SELECT rowid AS r FROM search_docs
      WHERE search_docs MATCH ${ftsExpr([probe])} AND rowid > ${from}
      ORDER BY rowid LIMIT ${budget}`.execute(db);
    const rowids = hits.rows.map((h) => Number(h.r));
    if (rowids.length === 0) {
      cursors.set(probe, Number.POSITIVE_INFINITY);
      continue;
    }
    const changed: number[] = [];
    for (const part of chunks(rowids)) {
      const got = await sql<{ rowid: number; body: string }>`SELECT g.rowid AS rowid,
        ${docBody('g')} AS body FROM search_bodies g WHERE g.rowid IN (${sql.join(part)})`.execute(
        db,
      );
      for (const g of got.rows) if (redact(g.body) !== g.body) changed.push(Number(g.rowid));
    }
    await indexBlocks(
      db,
      changed.filter((r) => r < TOOL_ROWID_BASE),
      ctx,
    );
    await indexToolCalls(
      db,
      changed
        .filter((r) => r >= TOOL_ROWID_BASE && r < PROMPT_ROWID_BASE)
        .map((r) => r - TOOL_ROWID_BASE),
      ctx,
    );
    await indexPrompts(
      db,
      changed.filter((r) => r >= PROMPT_ROWID_BASE).map((r) => r - PROMPT_ROWID_BASE),
      ctx,
    );
    indexed += changed.length;
    cursors.set(probe, rowids.at(-1) ?? Number.POSITIVE_INFINITY);
    budget -= rowids.length;
    if (budget <= 0) return { indexed, done: false };
  }
  await db
    .insertInto('app_state')
    .values({ key: SEARCH_MASK_KEY, value: hash })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value: hash }))
    .execute();
  cursors.clear();
  return { indexed, done: true };
}
