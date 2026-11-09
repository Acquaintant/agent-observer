/** Read side (design.md §5.1, §6). Returns previews only; blob bodies go through BlobStore. */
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
  type RawBodyResponse,
  type RawRef,
  type RequestHeader,
  type SearchFilter,
  type SearchHits,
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
import { readSourceSlice, SOURCE_CHANGED } from '@agent-observer/source';
import {
  InvalidArgumentError,
  NotFoundError,
  type QueryRepository,
  type RawBodyStats,
  type RawBodyTarget,
  RESYNC,
  type Resync,
  SourceChangedError,
} from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import { bytesToHex, decode, hexToBytes } from './codec';
import { PRIVATE_VALUES_KEY, TRIMMED_KEY } from './ingest-repo';
import { getCompactionRawCalls, getRawBody, getRawBodyJson, getRawBodyStats } from './raw-bodies';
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
import { search } from './search';

type Db = Kysely<Database>;

const MAX_PAGE = 500;

const NL = 0x0a;
const CR = 0x0d;

/**
 * The record at `[start, start + len)` of `bytes`, when that range is exactly one line: it
 * starts where a line starts (`atLineStart`: `bytes` itself starts at one), holds no line
 * break, and is followed by the line's terminator. Anything else — a range inside a line,
 * across lines, or past what `bytes` holds — is null (design.md §6: `/api/raw` serves records,
 * not byte ranges).
 */
function recordAt(
  bytes: Uint8Array,
  start: number,
  len: number,
  atLineStart: boolean,
): string | null {
  const end = start + len;
  if (start < 0 || len <= 0 || end >= bytes.length) return null;
  if (start === 0 ? !atLineStart : bytes[start - 1] !== NL) return null;
  const after = bytes[end];
  if (after !== NL && !(after === CR && bytes[end + 1] === NL)) return null;
  const line = bytes.subarray(start, end);
  if (line.includes(NL)) return null;
  return new TextDecoder().decode(line);
}

function isJsonLine(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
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

  /** Full-text search over `search_docs` (search.ts; design.md §6). */
  async searchSessions(text: string, filter: SearchFilter, page: PageRequest): Promise<SearchHits> {
    const limit = Math.max(1, Math.min(page.limit, MAX_PAGE));
    return search(this.#db, text, filter, limit, page.cursor);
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
    // A call still pending when its session has ended never gets a result: it reads
    // `interrupted` (derived on read, so a resumed session shows it pending again; design §3.1).
    const over = await db
      .selectFrom('sessions')
      .select('status')
      .where('id', '=', id.sessionId)
      .executeTakeFirst();
    const ended = over !== undefined && over.status !== 'live' && over.status !== 'idle';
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
          ended && c.status === 'pending' ? { ...c, status: 'interrupted' } : c,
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
    // The compaction call itself, when Claude Code's raw bodies captured it (design.md §4.4):
    // its request ends with the compaction prompt, its response is the summary as generated.
    // A compaction can make several calls: `rawBody` is the one that produced the summary.
    const rawCalls = await getCompactionRawCalls(this.#db, sid, id.seq);
    const raw = { body: rawCalls.find((c) => c.summaryCall) ?? rawCalls.at(-1) ?? null };
    if (raw.body) {
      const have = new Set<string>();
      if (raw.body.prompt) have.add('prompt');
      if (raw.body.response) have.add('rawOutput');
      compaction.missing = compaction.missing.filter((m) => !have.has(m));
    }
    return {
      compaction,
      ...(summary ? { summary } : {}),
      ...(raw.body ? { rawBody: raw.body, rawCalls } : {}),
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

  /**
   * One ingested record, never an arbitrary byte range (design.md §6).
   *
   * The raw archive is asked first (Claude sources): it holds the ingested bytes themselves,
   * so the source file is not opened at all, and the range must be exactly one of its lines.
   *
   * Without an archive (Codex, or a pruned session) the record is read back from the source
   * file, and only when the range is a raw ref some row of the file's sessions carries (same
   * offset and length), inside what was committed, and the file is registered as present.
   * Then (`readSourceSlice`: a regular file, no link followed, the checkpoint's inode):
   *  - a file under a configured root must still be at least as long as what was committed.
   *    The agent appends to it between scans, and that must not hide records already read. A
   *    root file rewritten in place can then serve its own new bytes at a known ref (as before
   *    this rule existed), until the next scan rebuilds the session;
   *  - an imported file must be exactly as the checkpoint saw it (size, mtime, ctime): nothing
   *    follows it, so after any change it serves nothing until the next scan or import.
   * A file that is there but fails this is a `SourceChangedError` (the API's 409), so the
   * reader can be told why and when it will work again; anything else is null.
   */
  async getRaw(ref: RawRef): Promise<string | null> {
    if (
      !Number.isSafeInteger(ref.fileId) ||
      !Number.isSafeInteger(ref.offset) ||
      !Number.isSafeInteger(ref.len) ||
      ref.len <= 0 ||
      ref.offset < 0
    )
      return null;
    const file = await this.#db
      .selectFrom('files')
      .innerJoin('sources', 'sources.id', 'files.source_id')
      .select([
        'files.path',
        'files.codec',
        'files.status',
        'files.dev',
        'files.ino',
        'files.size',
        'files.mtime_ms',
        'files.ctime_ms',
        'files.committed_offset',
        'sources.origin',
      ])
      .where('files.id', '=', ref.fileId)
      .executeTakeFirst();
    if (!file) return null;
    const chunk = await this.#db
      .selectFrom('raw_chunks')
      .select(['start_offset', 'end_offset', 'codec', 'data'])
      .where('file_id', '=', ref.fileId)
      .where('start_offset', '<=', ref.offset)
      .where('end_offset', '>=', ref.offset + ref.len)
      .orderBy('start_offset', 'desc')
      .executeTakeFirst();
    if (chunk) {
      // A chunk holds whole lines and starts at one.
      const data = decode(chunk.codec, chunk.data);
      return recordAt(data, ref.offset - chunk.start_offset, ref.len, true);
    }
    // `missing`: the path does not hold the file any more (it may hold something else, whose
    // stat a refusing scan recorded); `superseded`: its refs moved to the surviving copy.
    if (file.status !== 'active' && file.status !== 'idle') return null;
    if (ref.offset + ref.len >= file.committed_offset) return null;
    if (!(await this.#knownRawRef(ref))) return null;
    const imported = file.origin === 'import';
    // Registered, but ingest has not recorded what it looks like yet (a copy that just took
    // the checkpoint over): not known to be the file the ref was read from.
    if (file.dev === null || file.ino === null || (imported && file.mtime_ms === null))
      throw new SourceChangedError();
    // One byte before (the previous line's end) and two after (this line's terminator).
    const from = Math.max(0, ref.offset - 1);
    const bytes = await readSourceSlice(file.path, {
      codec: file.codec === 'zstd' ? 'zstd' : 'none',
      offset: from,
      len: ref.offset - from + ref.len + 2,
      dev: file.dev,
      ino: file.ino,
      exact: imported,
      ...(imported
        ? { same: { size: file.size, mtimeMs: file.mtime_ms ?? -1, ctimeMs: file.ctime_ms } }
        : { minSize: file.committed_offset }),
    });
    if (bytes === null) return null;
    if (bytes === SOURCE_CHANGED) throw new SourceChangedError();
    // A stored ref is one line. When the bytes there are not one any more, the file was
    // rewritten since: nothing leaves.
    const text = recordAt(bytes, ref.offset - from, ref.len, from === 0);
    if (text === null || !isJsonLine(text)) throw new SourceChangedError();
    return text;
  }

  /**
   * Whether some derived row carries exactly this raw ref. Looked up among the rows of the
   * sessions the file belongs to (indexed by session), not by scanning every table.
   */
  async #knownRawRef(ref: RawRef): Promise<boolean> {
    const at = sql`raw_file_id = ${ref.fileId} AND raw_offset = ${ref.offset} AND raw_len = ${ref.len}`;
    const mine = sql`session_id IN (SELECT session_id FROM session_files WHERE file_id = ${ref.fileId})`;
    const r = await sql<{ hit: number }>`
      SELECT 1 AS hit WHERE
        EXISTS (SELECT 1 FROM context_items WHERE ${at})
        OR EXISTS (SELECT 1 FROM steps WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM turns WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM tool_calls WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM tool_calls WHERE ${mine} AND raw_file_id = ${ref.fileId}
                   AND result_raw_offset = ${ref.offset} AND result_raw_len = ${ref.len})
        OR EXISTS (SELECT 1 FROM content_blocks WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM hook_runs WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM compactions WHERE ${mine} AND ${at})
        OR EXISTS (SELECT 1 FROM sessions
                   WHERE id IN (SELECT session_id FROM session_files WHERE file_id = ${ref.fileId})
                   AND ${at})`.execute(this.#db);
    return r.rows.length > 0;
  }

  getRawBody(target: RawBodyTarget): Promise<RawBodyResponse> {
    return getRawBody(this.#db, target);
  }

  getRawBodyJson(target: RawBodyTarget, which: 'request' | 'response'): Promise<unknown | null> {
    return getRawBodyJson(this.#db, target, which);
  }

  getRawBodyStats(): Promise<RawBodyStats> {
    return getRawBodyStats(this.#db);
  }

  async privateValues(): Promise<string[]> {
    const row = await this.#db
      .selectFrom('app_state')
      .select('value')
      .where('key', '=', PRIVATE_VALUES_KEY)
      .executeTakeFirst();
    return row ? (JSON.parse(row.value) as string[]) : [];
  }

  async lastChangeSeq(): Promise<number> {
    const r = await sql<{ m: number | null }>`SELECT max(seq) AS m FROM change_log`.execute(
      this.#db,
    );
    const max = Number(r.rows[0]?.m ?? 0);
    if (max > 0) return max;
    // An emptied log still continues the numbering (AUTOINCREMENT).
    const t = await this.#db
      .selectFrom('app_state')
      .select('value')
      .where('key', '=', TRIMMED_KEY)
      .executeTakeFirst();
    return t ? Number(t.value) : 0;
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
