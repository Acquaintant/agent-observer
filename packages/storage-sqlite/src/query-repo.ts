/** Read side (design.md §5.1, §6). Returns previews only; blob bodies go through BlobStore. */
import { open } from 'node:fs/promises';
import {
  type BlobRef,
  type Change,
  type ChangeKind,
  type CompactionDetail,
  type CompactionId,
  type ContextSnapshot,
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
  StorageError,
} from '@agent-observer/storage';
import { type Kysely, sql } from 'kysely';
import { bytesToHex, decode, hexToBytes } from './codec';
import { PRIVATE_VALUES_KEY, TRIMMED_KEY } from './ingest-repo';
import {
  type BlobLookup,
  blobRef,
  blockFromRow,
  compactionFromRow,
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
    let q = this.#db.selectFrom('sessions').selectAll().where('adapter_version', '>', 0);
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
      ...tools.flatMap((c) => [c.input_blob_id, c.output_blob_id]),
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

  async getContextCurve(sessionId: SessionId): Promise<CurvePoint[]> {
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
      .select(['seq', 'before_step_seq'])
      .where('session_id', '=', sessionId)
      .where('before_step_seq', 'is not', null)
      .execute();
    const byStep = new Map(marks.map((m) => [m.before_step_seq as number, m.seq]));
    return steps.map((s) => ({
      stepSeq: s.seq,
      turnSeq: s.turn_seq,
      contextTokens: s.context_tokens,
      outputTokens: s.output_tokens ?? 0,
      epoch: s.context_epoch,
      at: s.started_at,
      ...(byStep.has(s.seq) ? { compactionSeq: byStep.get(s.seq) as number } : {}),
    }));
  }

  /** M1: the compaction row and its summary block; context items arrive with M2. */
  async getCompaction(compactionId: CompactionId): Promise<CompactionDetail> {
    const id = parseEntityIdOf(compactionId, 'compaction');
    if (!id) throw new NotFoundError('compaction', compactionId);
    const k = await this.#db
      .selectFrom('compactions as k')
      .leftJoin('content_blocks as b', 'b.id', 'k.summary_block_id')
      .selectAll('k')
      .select('b.seq as summary_seq')
      .where('k.session_id', '=', id.sessionId)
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
    const snap = async (stepSeq: number | null, epoch: number): Promise<ContextSnapshot> => {
      const s =
        stepSeq === null
          ? undefined
          : await this.#db
              .selectFrom('steps as s')
              .leftJoin('request_headers as h', 'h.id', 's.request_header_id')
              .select(['s.context_tokens', 'h.hash'])
              .where('s.session_id', '=', id.sessionId)
              .where('s.seq', '=', stepSeq)
              .executeTakeFirst();
      const hash = bytesToHex(s?.hash ?? null);
      return {
        sessionId: id.sessionId,
        stepSeq: stepSeq ?? -1,
        epoch,
        items: [],
        tokensEst: s?.context_tokens ?? 0,
        ...(hash !== null ? { requestHeaderHash: hash } : {}),
      };
    };
    return {
      compaction,
      ...(summary ? { summary } : {}),
      shadowedItems: [],
      keptItems: [],
      before: await snap(k.after_step_seq, k.epoch_before),
      after: await snap(k.before_step_seq, k.epoch_after),
    };
  }

  getContextAt(_sessionId: SessionId, _stepSeq: number): Promise<ContextSnapshot> {
    return Promise.reject(
      new StorageError(
        'getContextAt is not implemented yet (the context-window model lands in M2)',
      ),
    );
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
    return {
      a: ha,
      b: hb,
      toolsAdded: hb.toolNames.filter((n) => !ta.has(n)),
      toolsRemoved: ha.toolNames.filter((n) => !tb.has(n)),
      systemChanged: ha.system?.hash !== hb.system?.hash,
      paramsChanged: [...keys]
        .filter((k) => JSON.stringify(ha.params[k]) !== JSON.stringify(hb.params[k]))
        .sort(),
    };
  }

  async getRaw(ref: RawRef): Promise<string | null> {
    if (ref.len <= 0 || ref.offset < 0) return null;
    const file = await this.#db
      .selectFrom('files')
      .select(['path', 'codec'])
      .where('id', '=', ref.fileId)
      .executeTakeFirst();
    if (!file) return null;
    if (file.codec === 'none') {
      const bytes = await readSlice(file.path, ref.offset, ref.len);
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
