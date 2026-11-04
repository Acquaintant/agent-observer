/** Read side (design.md §5.1, §6). Returns previews only; blob bodies go through BlobStore. */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import {
  type BlobRef,
  type Change,
  type ChangeKind,
  type CompactionDetail,
  type CompactionId,
  type CompactionTrigger,
  type ContentBlock,
  type ContextCurve,
  type ContextItem,
  type ContextSnapshot,
  type CurveCompaction,
  type CurvePoint,
  type HeaderDiff,
  type PageRequest,
  parseEntityIdOf,
  parseSessionCursor,
  type RawRef,
  type RequestHeader,
  type SearchHit,
  type SessionFilter,
  type SessionId,
  type SessionLink,
  type SessionLinkKind,
  type SessionNode,
  type SessionSummary,
  type Turn,
  type TurnDetail,
  type TurnId,
} from '@agent-observer/model';
import {
  InvalidArgumentError,
  NotFoundError,
  type QueryRepository,
  RESYNC,
  type Resync,
} from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import { bytesToHex, decode, hexToBytes } from './codec';
import { PRIVATE_VALUES_KEY, TRIMMED_KEY } from './ingest-repo';
import {
  type BlobLookup,
  blobRef,
  blockFromRow,
  compactionFromRow,
  contextItemFromRow,
  headerFromRow,
  hookFromRow,
  parseJson,
  stepFromRow,
  summaryFromRow,
  toolFromRow,
  turnFromRow,
} from './rows';
import type { Database } from './schema';

type Db = Kysely<Database>;

const MAX_PAGE = 500;

function lineText(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function isJsonLine(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

async function readSlice(path: string, offset: number, len: number): Promise<Uint8Array | null> {
  try {
    const fh = await open(path, 'r');
    try {
      const buf = new Uint8Array(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      return bytesRead === len ? buf : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * `len` bytes at decompressed `offset` of a `.zst` source file (Codex). Streams and stops once
 * the range is decoded, so only the prefix up to the line is decompressed.
 */
async function readZstdSlice(
  path: string,
  offset: number,
  len: number,
): Promise<Uint8Array | null> {
  const end = offset + len;
  const out = new Uint8Array(len);
  let pos = 0;
  let got = 0;
  const input = createReadStream(path);
  const z = createZstdDecompress();
  try {
    input.pipe(z);
    for await (const chunk of z as AsyncIterable<Buffer>) {
      const from = Math.max(offset, pos);
      const to = Math.min(end, pos + chunk.length);
      if (to > from) {
        out.set(chunk.subarray(from - pos, to - pos), from - offset);
        got += to - from;
      }
      pos += chunk.length;
      if (pos >= end) break;
    }
  } catch {
    return null;
  } finally {
    input.destroy();
    z.destroy();
  }
  return got === len ? out : null;
}

interface ItemFilter {
  epoch: number;
  droppedByCompactionId?: number;
  addedAtOrBefore?: number;
  /** Only items still in the context at this step (not dropped at or before it). */
  liveAt?: number;
}

interface ItemsAndBlocks {
  items: ContextItem[];
  blocks: ContentBlock[];
}

/** A step and its request header's token estimate. */
interface StepHeaderRow {
  seq: number;
  epoch: number;
  contextTokens: number | null;
  hash: string | null;
  headerTokensEst: number;
}

/** JSON with sorted object keys, so equal definitions compare equal. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Lowest adapter version over a session's (non-superseded) files; see `summaryFromRow`. */
const MIN_FILE_VERSION = sql<number | null>`(SELECT MIN(f.adapter_version) FROM session_files sf
  JOIN files f ON f.id = sf.file_id
  WHERE sf.session_id = sessions.id AND f.status != 'superseded')`.as('min_file_version');

export class SqliteQueryRepository implements QueryRepository {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Loads blob metadata for the given ids. */
  async #blobs(ids: (number | null)[]): Promise<BlobLookup> {
    const want = [...new Set(ids.filter((x): x is number => x !== null))];
    const map = new Map<number, BlobRef>();
    for (let i = 0; i < want.length; i += 500) {
      const rows = await this.#db
        .selectFrom('blobs')
        .select(['id', 'hash', 'raw_len', 'media_type'])
        .where('id', 'in', want.slice(i, i + 500))
        .execute();
      for (const r of rows) map.set(r.id, blobRef(r) as BlobRef);
    }
    return (id) => (id === null ? undefined : map.get(id));
  }

  async listSessions(filter: SessionFilter, page: PageRequest): Promise<SessionSummary[]> {
    let q = this.#db
      .selectFrom('sessions')
      .selectAll()
      .select(MIN_FILE_VERSION)
      .where('adapter_version', '>', 0);
    if (filter.rootsOnly !== false)
      q = q.where('parent_session_id', 'is', null).where('depth', '=', 0);
    if (filter.agent) q = q.where('agent', '=', filter.agent);
    if (filter.cwd !== undefined) q = q.where('cwd', '=', filter.cwd);
    if (filter.status && filter.status.length > 0) q = q.where('status', 'in', filter.status);
    const cursor = page.cursor ? parseSessionCursor(page.cursor) : null;
    if (page.cursor && !cursor) throw new InvalidArgumentError(`invalid cursor: ${page.cursor}`);
    if (cursor) {
      q = q.where(
        sql<boolean>`(coalesce(last_event_at, 0) < ${cursor.lastEventAt}
          OR (coalesce(last_event_at, 0) = ${cursor.lastEventAt} AND id < ${cursor.id}))`,
      );
    }
    const rows = await q
      .orderBy(sql`coalesce(last_event_at, 0)`, 'desc')
      .orderBy('id', 'desc')
      .limit(Math.max(1, Math.min(page.limit, MAX_PAGE)))
      .execute();
    return rows.map(summaryFromRow);
  }

  /**
   * Substring search over content block text only (tool inputs/outputs are not searched yet).
   * The FTS5 index (`search_docs`) is populated from M4; until then this scans with LIKE, which
   * is fine for small archives.
   */
  async searchSessions(
    text: string,
    filter: SessionFilter,
    page: PageRequest,
  ): Promise<SearchHit[]> {
    const needle = text.trim();
    if (needle.length === 0) return [];
    const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const limit = Math.max(1, Math.min(page.limit, MAX_PAGE));
    let q = this.#db
      .selectFrom('content_blocks as b')
      .innerJoin('sessions as s', 's.id', 'b.session_id')
      .leftJoin('turns as t', 't.id', 'b.turn_id')
      .select(['b.session_id', 'b.seq', 'b.text', 't.seq as turn_seq', 't.started_at'])
      .where(sql<boolean>`b.text LIKE ${like} ESCAPE '\\'`);
    if (filter.agent) q = q.where('s.agent', '=', filter.agent);
    if (filter.cwd !== undefined) q = q.where('s.cwd', '=', filter.cwd);
    if (filter.status && filter.status.length > 0) q = q.where('s.status', 'in', filter.status);
    const rows = await q.orderBy('b.id', 'desc').limit(limit).execute();
    return rows.map((r) => {
      const t = r.text ?? '';
      const i = Math.max(0, t.toLowerCase().indexOf(needle.toLowerCase()) - 60);
      return {
        sessionId: r.session_id as SessionId,
        kind: 'block' as const,
        ref: r.seq,
        ...(r.turn_seq !== null ? { turnSeq: r.turn_seq } : {}),
        snippet: t.slice(i, i + 200),
        at: r.started_at,
      };
    });
  }

  async getSessionTree(rootSessionId: SessionId): Promise<SessionNode[]> {
    const rows = await this.#db
      .selectFrom('sessions')
      .selectAll()
      .select(MIN_FILE_VERSION)
      .where((eb) =>
        eb.or([eb('id', '=', rootSessionId), eb('root_session_id', '=', rootSessionId)]),
      )
      .where((eb) => eb.or([eb('adapter_version', '>', 0), eb('id', '=', rootSessionId)]))
      .orderBy('depth')
      .orderBy(sql`coalesce(started_at, 0)`)
      .orderBy('id')
      .execute();
    if (rows.length === 0) return [];
    const links = await this.#db
      .selectFrom('session_links')
      .selectAll()
      .where(
        'child_session_id',
        'in',
        rows.map((r) => r.id),
      )
      .execute();
    const byChild = new Map<string, SessionLink>();
    for (const l of links) {
      const prev = byChild.get(l.child_session_id);
      if (prev && prev.kind === 'subagent') continue;
      byChild.set(l.child_session_id, {
        parentSessionId: l.parent_session_id as SessionId,
        childSessionId: l.child_session_id as SessionId,
        kind: l.kind as SessionLinkKind,
        ...(l.via_tool_call_id !== null ? { viaToolCallId: l.via_tool_call_id } : {}),
        ...(l.meta !== null ? { meta: parseJson(l.meta) } : {}),
      });
    }
    return rows.map((r) => {
      const link = byChild.get(r.id);
      return { session: summaryFromRow(r), ...(link ? { link } : {}) };
    });
  }

  async #turnUsage(sessionId: string, turnIds?: number[]) {
    let q = this.#db
      .selectFrom('steps')
      .select([
        'turn_id',
        sql<number>`coalesce(sum(input_tokens), 0)`.as('input'),
        sql<number>`coalesce(sum(output_tokens), 0)`.as('output'),
        sql<number>`coalesce(sum(cache_read_tokens), 0)`.as('cache_read'),
        sql<number>`coalesce(sum(cache_write_tokens), 0)`.as('cache_write'),
        sql<number>`coalesce(sum(reasoning_tokens), 0)`.as('reasoning'),
      ])
      .where('session_id', '=', sessionId)
      .groupBy('turn_id');
    if (turnIds) q = q.where('turn_id', 'in', turnIds);
    const rows = await q.execute();
    return new Map(
      rows.map((r) => [
        r.turn_id,
        {
          input: Number(r.input),
          output: Number(r.output),
          cacheRead: Number(r.cache_read),
          cacheWrite: Number(r.cache_write),
          reasoning: Number(r.reasoning),
        },
      ]),
    );
  }

  async getTurns(sessionId: SessionId): Promise<Turn[]> {
    const rows = await this.#db
      .selectFrom('turns as t')
      .leftJoin('content_blocks as b', 'b.id', 't.prompt_block_id')
      .selectAll('t')
      .select('b.seq as prompt_seq')
      .where('t.session_id', '=', sessionId)
      .orderBy('t.seq')
      .execute();
    if (rows.length === 0) return [];
    const usage = await this.#turnUsage(sessionId);
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    return rows.map((r) => turnFromRow(r, usage.get(r.id) ?? zero, r.prompt_seq));
  }

  async getTurnDetail(turnId: TurnId): Promise<TurnDetail> {
    const id = parseEntityIdOf(turnId, 'turn');
    if (!id) throw new NotFoundError('turn', turnId);
    const db = this.#db;
    const t = await db
      .selectFrom('turns as t')
      .leftJoin('content_blocks as b', 'b.id', 't.prompt_block_id')
      .selectAll('t')
      .select('b.seq as prompt_seq')
      .where('t.session_id', '=', id.sessionId)
      .where('t.seq', '=', id.seq)
      .executeTakeFirst();
    if (!t) throw new NotFoundError('turn', turnId);
    const usage = (await this.#turnUsage(id.sessionId, [t.id])).get(t.id) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    };
    const steps = await db
      .selectFrom('steps as s')
      .leftJoin('request_headers as h', 'h.id', 's.request_header_id')
      .selectAll('s')
      .select('h.hash as header_hash')
      .where('s.turn_id', '=', t.id)
      .orderBy('s.seq')
      .execute();
    const stepSeq = new Map(steps.map((s) => [s.id, s.seq]));
    const blocks = await db
      .selectFrom('content_blocks')
      .selectAll()
      .where('turn_id', '=', t.id)
      .orderBy('seq')
      .execute();
    const blockSeq = new Map(blocks.map((b) => [b.id, b.seq]));
    const tools = await db
      .selectFrom('tool_calls as c')
      .leftJoin('content_blocks as b', 'b.id', 'c.output_block_id')
      .selectAll('c')
      .select([
        'b.seq as out_seq',
        sql<string | null>`(SELECT l.child_session_id FROM session_links l
          WHERE l.parent_session_id = c.session_id AND l.via_tool_call_id = c.native_call_id
          ORDER BY l.kind = 'subagent' DESC LIMIT 1)`.as('linked'),
      ])
      .where('c.turn_id', '=', t.id)
      .orderBy('c.seq')
      .execute();
    const hooks = await db
      .selectFrom('hook_runs')
      .selectAll()
      .where('turn_id', '=', t.id)
      .orderBy('seq')
      .execute();
    const seqs = steps.map((s) => s.seq);
    const compactions =
      seqs.length === 0
        ? []
        : await db
            .selectFrom('compactions as k')
            .leftJoin('content_blocks as b', 'b.id', 'k.summary_block_id')
            .selectAll('k')
            .select('b.seq as summary_seq')
            .where('k.session_id', '=', id.sessionId)
            .where((eb) =>
              eb.or([
                eb('k.before_step_seq', 'in', seqs),
                eb.and([eb('k.after_step_seq', 'in', seqs), eb('k.before_step_seq', 'is', null)]),
              ]),
            )
            .orderBy('k.seq')
            .execute();
    const blob = await this.#blobs([
      ...blocks.map((b) => b.blob_id),
      ...tools.flatMap((c) => [c.input_blob_id, c.output_blob_id, c.extra_blob_id]),
      ...hooks.flatMap((h) => [h.stdout_blob_id, h.stderr_blob_id]),
    ]);
    const turnSeqOf = () => t.seq;
    return {
      turn: turnFromRow(t, usage, t.prompt_seq),
      steps: steps.map((s) => stepFromRow(s, t.seq, bytesToHex(s.header_hash))),
      blocks: blocks.map((b) =>
        blockFromRow(
          b,
          turnSeqOf(),
          b.step_id === null ? null : (stepSeq.get(b.step_id) ?? null),
          blob,
        ),
      ),
      toolCalls: tools.map((c) =>
        toolFromRow(
          c,
          t.seq,
          stepSeq.get(c.step_id) ?? 0,
          c.out_seq ??
            (c.output_block_id !== null ? (blockSeq.get(c.output_block_id) ?? null) : null),
          blob,
          c.linked,
        ),
      ),
      hooks: hooks.map((h) =>
        hookFromRow(h, t.seq, h.step_id === null ? null : (stepSeq.get(h.step_id) ?? null), blob),
      ),
      compactions: compactions.map((k) => compactionFromRow(k, k.summary_seq)),
    };
  }

  async getContextCurve(sessionId: SessionId): Promise<ContextCurve> {
    const steps = await this.#db
      .selectFrom('steps as s')
      .innerJoin('turns as t', 't.id', 's.turn_id')
      .select([
        's.seq',
        't.seq as turn_seq',
        's.context_tokens',
        's.output_tokens',
        's.context_epoch',
        's.started_at',
      ])
      .where('s.session_id', '=', sessionId)
      .orderBy('s.seq')
      .execute();
    const marks = await this.#db
      .selectFrom('compactions')
      .select([
        'seq',
        'trigger',
        'at',
        'epoch_before',
        'epoch_after',
        'after_step_seq',
        'before_step_seq',
        'pre_tokens',
        'post_tokens',
      ])
      .where('session_id', '=', sessionId)
      .orderBy('seq')
      .execute();
    if (steps.length === 0 && marks.length === 0) {
      const known = await this.#db
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', sessionId)
        .where('adapter_version', '>', 0)
        .executeTakeFirst();
      if (!known) throw new NotFoundError('session', sessionId);
    }
    // Every compaction right before a step (back-to-back compactions share one).
    const byStep = new Map<number, number[]>();
    for (const m of marks) {
      if (m.before_step_seq === null) continue;
      byStep.set(m.before_step_seq, [...(byStep.get(m.before_step_seq) ?? []), m.seq]);
    }
    const points: CurvePoint[] = steps.map((s) => ({
      stepSeq: s.seq,
      turnSeq: s.turn_seq,
      contextTokens: s.context_tokens,
      outputTokens: s.output_tokens ?? 0,
      epoch: s.context_epoch,
      at: s.started_at,
      ...(byStep.has(s.seq) ? { compactionSeqs: byStep.get(s.seq) as number[] } : {}),
    }));
    const compactions: CurveCompaction[] = marks.map((m) => ({
      seq: m.seq,
      trigger: (m.trigger ?? 'unknown') as CompactionTrigger,
      at: m.at,
      epochBefore: m.epoch_before,
      epochAfter: m.epoch_after,
      ...(m.after_step_seq !== null ? { afterStepSeq: m.after_step_seq } : {}),
      ...(m.before_step_seq !== null ? { beforeStepSeq: m.before_step_seq } : {}),
      ...(m.pre_tokens !== null ? { preTokens: m.pre_tokens } : {}),
      ...(m.post_tokens !== null ? { postTokens: m.post_tokens } : {}),
    }));
    const n = await this.#db
      .selectFrom('context_items')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('session_id', '=', sessionId)
      .executeTakeFirst();
    return { points, compactions, contextItemCount: Number(n?.n ?? 0) };
  }

  /** Context items of one epoch matching `f`, in seq order, with their block previews. */
  async #items(sessionId: SessionId, f: ItemFilter): Promise<ItemsAndBlocks> {
    let q = this.#db
      .selectFrom('context_items as i')
      .leftJoin('content_blocks as cb', 'cb.id', 'i.block_id')
      .leftJoin('compactions as k', 'k.id', 'i.dropped_by_compaction_id')
      .selectAll('i')
      .select(['cb.seq as block_seq', 'k.seq as compaction_seq'])
      .where('i.session_id', '=', sessionId)
      .where('i.epoch', '=', f.epoch);
    if (f.droppedByCompactionId !== undefined)
      q = q.where('i.dropped_by_compaction_id', '=', f.droppedByCompactionId);
    if (f.addedAtOrBefore !== undefined) q = q.where('i.added_step_seq', '<=', f.addedAtOrBefore);
    const live = f.liveAt;
    if (live !== undefined)
      q = q.where((eb) =>
        eb.or([eb('i.dropped_step_seq', 'is', null), eb('i.dropped_step_seq', '>', live)]),
      );
    const rows = await q.orderBy('i.seq').execute();
    const items = rows.map((r) => contextItemFromRow(r, r.block_seq, r.compaction_seq));
    const ids = [...new Set(rows.map((r) => r.block_id).filter((x): x is number => x !== null))];
    const blocks: ContentBlock[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const b = await this.#db
        .selectFrom('content_blocks as b')
        .leftJoin('turns as t', 't.id', 'b.turn_id')
        .leftJoin('steps as s', 's.id', 'b.step_id')
        .selectAll('b')
        .select(['t.seq as turn_seq', 's.seq as step_seq'])
        .where('b.id', 'in', ids.slice(i, i + 500))
        .execute();
      const blob = await this.#blobs(b.map((x) => x.blob_id));
      for (const x of b) blocks.push(blockFromRow(x, x.turn_seq, x.step_seq, blob));
    }
    blocks.sort((a, b) => a.seq - b.seq);
    return { items, blocks };
  }

  /** Step row with its request header's token estimates. */
  async #stepHeader(
    sessionId: SessionId,
    stepSeq: number | null,
  ): Promise<StepHeaderRow | undefined> {
    if (stepSeq === null) return undefined;
    const r = await this.#db
      .selectFrom('steps as s')
      .leftJoin('request_headers as h', 'h.id', 's.request_header_id')
      .select([
        's.seq',
        's.context_epoch',
        's.context_tokens',
        'h.hash',
        'h.system_tokens_est',
        'h.tools_tokens_est',
      ])
      .where('s.session_id', '=', sessionId)
      .where('s.seq', '=', stepSeq)
      .executeTakeFirst();
    return r
      ? {
          seq: r.seq,
          epoch: r.context_epoch,
          contextTokens: r.context_tokens,
          hash: bytesToHex(r.hash ?? null),
          headerTokensEst: (r.system_tokens_est ?? 0) + (r.tools_tokens_est ?? 0),
        }
      : undefined;
  }

  #snapshot(
    sessionId: SessionId,
    stepSeq: number,
    epoch: number,
    step: StepHeaderRow | undefined,
    reported: number | null,
    { items, blocks }: ItemsAndBlocks,
  ): ContextSnapshot {
    const headerTokensEst = step?.headerTokensEst ?? 0;
    const hash = step?.hash ?? null;
    return {
      sessionId,
      stepSeq,
      epoch,
      ...(hash !== null ? { requestHeaderHash: hash } : {}),
      items,
      blocks,
      headerTokensEst,
      tokensEst: headerTokensEst + items.reduce((n, i) => n + (i.tokensEst ?? 0), 0),
      reportedTokens: reported,
    };
  }

  async getCompaction(compactionId: CompactionId): Promise<CompactionDetail> {
    const id = parseEntityIdOf(compactionId, 'compaction');
    if (!id) throw new NotFoundError('compaction', compactionId);
    const sid = id.sessionId;
    const k = await this.#db
      .selectFrom('compactions as k')
      .leftJoin('content_blocks as b', 'b.id', 'k.summary_block_id')
      .selectAll('k')
      .select('b.seq as summary_seq')
      .where('k.session_id', '=', sid)
      .where('k.seq', '=', id.seq)
      .executeTakeFirst();
    if (!k) throw new NotFoundError('compaction', compactionId);
    const compaction = compactionFromRow(k, k.summary_seq);
    let summary: CompactionDetail['summary'];
    if (k.summary_block_id !== null) {
      const b = await this.#db
        .selectFrom('content_blocks as b')
        .leftJoin('turns as t', 't.id', 'b.turn_id')
        .leftJoin('steps as s', 's.id', 'b.step_id')
        .selectAll('b')
        .select(['t.seq as turn_seq', 's.seq as step_seq'])
        .where('b.id', '=', k.summary_block_id)
        .executeTakeFirst();
      if (b) summary = blockFromRow(b, b.turn_seq, b.step_seq, await this.#blobs([b.blob_id]));
    }
    // Before: everything of the old epoch this compaction dropped (the window at that moment).
    const before = await this.#items(sid, { epoch: k.epoch_before, droppedByCompactionId: k.id });
    // After: the new epoch as the first request after it saw it (or will see it).
    const next =
      k.before_step_seq ??
      before.items.find((i) => i.droppedStepSeq !== undefined)?.droppedStepSeq ??
      null;
    // Everything the compaction put into the new epoch (kept items included), whether or not a
    // request saw it: a back-to-back compaction can drop it again before the next request.
    const produced = await this.#items(sid, {
      epoch: k.epoch_after,
      ...(next !== null ? { addedAtOrBefore: next } : {}),
    });
    const after =
      next === null
        ? produced
        : await this.#items(sid, { epoch: k.epoch_after, addedAtOrBefore: next, liveAt: next });
    const keptItems = produced.items.filter((i) => i.kind === 'kept');
    const keptBlocks = new Set(keptItems.map((i) => i.blockSeq));
    const prevStep = await this.#stepHeader(sid, k.after_step_seq);
    const nextStep = await this.#stepHeader(sid, k.before_step_seq);
    // The reported size belongs to this epoch only if the next request was sent in it.
    const nextReported =
      nextStep && nextStep.epoch === k.epoch_after ? nextStep.contextTokens : null;
    return {
      compaction,
      ...(summary ? { summary } : {}),
      shadowedItems: before.items.filter((i) => !keptBlocks.has(i.blockSeq)),
      keptItems,
      before: this.#snapshot(
        sid,
        k.after_step_seq ?? -1,
        k.epoch_before,
        prevStep,
        prevStep?.contextTokens ?? null,
        before,
      ),
      after: this.#snapshot(
        sid,
        next ?? (k.after_step_seq ?? -1) + 1,
        k.epoch_after,
        // No request yet: the system prompt and tools are assumed unchanged.
        nextStep ?? prevStep,
        nextReported,
        after,
      ),
    };
  }

  async getContextAt(sessionId: SessionId, stepSeq: number): Promise<ContextSnapshot> {
    const step = await this.#stepHeader(sessionId, stepSeq);
    if (!step) throw new NotFoundError('step', `${sessionId}#s${stepSeq}`);
    const got = await this.#items(sessionId, {
      epoch: step.epoch,
      addedAtOrBefore: stepSeq,
      liveAt: stepSeq,
    });
    return this.#snapshot(sessionId, stepSeq, step.epoch, step, step.contextTokens, got);
  }

  async getRequestHeader(hash: string): Promise<RequestHeader> {
    if (!/^[0-9a-f]{64}$/i.test(hash)) throw new NotFoundError('request header', hash);
    const r = await this.#db
      .selectFrom('request_headers')
      .selectAll()
      .where('hash', '=', hexToBytes(hash))
      .executeTakeFirst();
    if (!r) throw new NotFoundError('request header', hash);
    return headerFromRow(r, await this.#blobs([r.system_blob_id, r.tools_blob_id]));
  }

  async diffRequestHeaders(a: string, b: string): Promise<HeaderDiff> {
    const [ha, hb] = [await this.getRequestHeader(a), await this.getRequestHeader(b)];
    const ta = new Set(ha.toolNames);
    const tb = new Set(hb.toolNames);
    const keys = new Set([...Object.keys(ha.params), ...Object.keys(hb.params)]);
    const [da, dbs] = [await this.#toolDefs(a), await this.#toolDefs(b)];
    return {
      a: ha,
      b: hb,
      toolsAdded: hb.toolNames.filter((n) => !ta.has(n)),
      toolsRemoved: ha.toolNames.filter((n) => !tb.has(n)),
      toolsChanged: ha.toolNames.filter(
        (n) => tb.has(n) && da.has(n) && dbs.has(n) && da.get(n) !== dbs.get(n),
      ),
      systemChanged: ha.system?.hash !== hb.system?.hash,
      paramsChanged: [...keys]
        .filter((k) => JSON.stringify(ha.params[k]) !== JSON.stringify(hb.params[k]))
        .sort(),
    };
  }

  /** Tool name → canonical JSON of its definition, from the header's tools blob. */
  async #toolDefs(hash: string): Promise<Map<string, string>> {
    const r = await this.#db
      .selectFrom('request_headers as h')
      .innerJoin('blobs as b', 'b.id', 'h.tools_blob_id')
      .select(['b.codec', 'b.data'])
      .where('h.hash', '=', hexToBytes(hash))
      .executeTakeFirst();
    const out = new Map<string, string>();
    if (!r) return out;
    try {
      const tools = JSON.parse(new TextDecoder().decode(decode(r.codec, r.data))) as unknown;
      if (Array.isArray(tools)) {
        for (const t of tools) {
          const name = (t as { name?: unknown } | null)?.name;
          if (typeof name === 'string') out.set(name, canonical(t));
        }
      }
    } catch {
      // not JSON: no per-tool comparison
    }
    return out;
  }

  async getRaw(ref: RawRef): Promise<string | null> {
    if (ref.len <= 0 || ref.offset < 0) return null;
    const file = await this.#db
      .selectFrom('files')
      .select(['path', 'codec'])
      .where('id', '=', ref.fileId)
      .executeTakeFirst();
    if (!file) return null;
    if (file.codec === 'none' || file.codec === 'zstd') {
      const bytes =
        file.codec === 'zstd'
          ? await readZstdSlice(file.path, ref.offset, ref.len)
          : await readSlice(file.path, ref.offset, ref.len);
      if (bytes) {
        const text = lineText(bytes);
        if (isJsonLine(text)) return text;
      }
    }
    const chunk = await this.#db
      .selectFrom('raw_chunks')
      .select(['start_offset', 'end_offset', 'codec', 'data'])
      .where('file_id', '=', ref.fileId)
      .where('start_offset', '<=', ref.offset)
      .where('end_offset', '>=', ref.offset + ref.len)
      .orderBy('start_offset', 'desc')
      .executeTakeFirst();
    if (!chunk) return null;
    const data = decode(chunk.codec, chunk.data);
    const start = ref.offset - chunk.start_offset;
    return lineText(data.subarray(start, start + ref.len));
  }

  async privateValues(): Promise<string[]> {
    const row = await this.#db
      .selectFrom('app_state')
      .select('value')
      .where('key', '=', PRIVATE_VALUES_KEY)
      .executeTakeFirst();
    return row ? (JSON.parse(row.value) as string[]) : [];
  }

  async changesSince(changeSeq: number): Promise<Change[] | Resync> {
    const trimmed = await this.#db
      .selectFrom('app_state')
      .select('value')
      .where('key', '=', TRIMMED_KEY)
      .executeTakeFirst();
    if (trimmed && changeSeq < Number(trimmed.value)) return RESYNC;
    const rows = await this.#db
      .selectFrom('change_log')
      .selectAll()
      .where('seq', '>', changeSeq)
      .orderBy('seq')
      .limit(5000)
      .execute();
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id as SessionId,
      revision: r.revision,
      kind: r.kind as ChangeKind,
      payload: parseJson(r.payload),
      at: r.at,
    }));
  }
}
