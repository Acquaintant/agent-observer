/**
 * Ingests one source file incrementally (design.md §5.4, architecture.md §3.6 file-task.ts).
 *
 * 1. Compare the file with its checkpoint: dev/ino/size/mtime first (no I/O beyond the stat),
 *    then head hash / tail fingerprint.
 * 2. Get a parser + assembler: reuse the cached instance when it stopped at `committed_offset`
 *    (its flush emitted nothing) or at `resume_offset`; otherwise replay `[0, resume_offset)`
 *    without writing (the replay rebuilds the parser's cross-turn state and the assembler's
 *    sequence counters and stats).
 * 3. Read from there to EOF and commit batches (2000 lines / 8 MiB / 50 ms). When reading starts
 *    before `committed_offset`, the first batch carries `truncateFrom`, so the re-parsed tail
 *    replaces the old one in the same transaction; deterministic keys make the result identical
 *    to a single pass.
 */
import { claudeCodeAdapter } from '@agent-observer/adapter-claude-code';
import {
  type Adapter,
  claudeSessionId,
  claudeSubagentSessionId,
  codexSessionId,
  type DiscoveredFile,
  type Parser,
  PRIVATE_KEYS,
  privateValues,
  type RawRecord,
  type SessionId,
  type SessionStatus,
} from '@agent-observer/model';
import {
  classifyFileChange,
  hasCompleteLine,
  headHash,
  type LineChunk,
  readLines,
  statFile,
  statUnchanged,
  tailFingerprint,
} from '@agent-observer/source';
import {
  type ChangeSet,
  emptyBatch,
  type FileCheckpoint,
  type IngestBatch,
  type IngestRepository,
  type RawChunk,
  SourceMissingError,
} from '@agent-observer/storage';
import { Assembler } from './assembler';
import { Batcher, type BatchLimits } from './batcher';

export const RAW_CHUNK_BYTES: number = 512 * 1024;

/** Adapters used when none are given (Codex joins in M3). */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [claudeCodeAdapter];

/** Session a file belongs to, derived from its name (Claude) or id (Codex). */
export function sessionIdForFile(file: DiscoveredFile): SessionId {
  const native = file.nativeSessionId;
  if (!native) throw new Error(`no session id for ${file.path}`);
  if (file.agent === 'codex') return codexSessionId(native);
  return file.role === 'subagent' && file.subagentId
    ? claudeSubagentSessionId(native, file.subagentId)
    : claudeSessionId(native);
}

/** Parser + assembler for one file, positioned at `offset` / `line`. */
export interface FileState {
  fileId: number;
  adapterVersion: number;
  parser: Parser;
  assembler: Assembler;
  offset: number;
  line: number;
  /** Account values learned from this file's private fields, and those already committed. */
  privateValues: Set<string>;
  sentPrivate: Set<string>;
}

export interface FileTaskDeps {
  repo: IngestRepository;
  /** Default: `DEFAULT_ADAPTERS`. */
  adapters?: readonly Adapter[];
  /** Cached parser states by path (kept across runs by the coordinator). */
  cache?: Map<string, FileState>;
  /** Liveness of the file's session; default `ended`. */
  statusFor?: (file: DiscoveredFile, sessionId: SessionId) => SessionStatus;
  limits?: Partial<BatchLimits>;
  /** Read size per syscall. */
  chunkSize?: number;
  onChanges?: (changes: ChangeSet) => void;
  now?: () => number;
  /**
   * Paths whose `error` status was already retried by this process. When given, an errored file
   * is retried once even if its stat did not change; without it only a stat change retries.
   */
  retried?: Set<string>;
}

export type FileTaskOutcome =
  | 'unchanged'
  | 'ingested'
  | 'rebuilt'
  | 'missing'
  | 'skipped'
  | 'error';

export interface FileTaskResult {
  outcome: FileTaskOutcome;
  fileId?: number;
  sessionId?: SessionId;
  batches: number;
  lines: number;
  error?: string;
}

function nativeIdForFile(file: DiscoveredFile): string | undefined {
  if (!file.nativeSessionId) return undefined;
  return file.role === 'subagent' && file.subagentId
    ? `${file.nativeSessionId}/agent-${file.subagentId}`
    : file.nativeSessionId;
}

function newState(
  file: DiscoveredFile,
  adapter: Adapter,
  fileId: number,
  sessionId: SessionId,
): FileState {
  const parser = adapter.createParser({ file, fileId, sessionId, startOffset: 0, startLine: 0 });
  const assembler = new Assembler({
    sessionId,
    agent: adapter.agent,
    nativeId:
      file.role === 'subagent' && file.subagentId
        ? `agent-${file.subagentId}`
        : (file.nativeSessionId ?? ''),
    adapterVersion: adapter.version,
  });
  return {
    fileId,
    adapterVersion: adapter.version,
    parser,
    assembler,
    offset: 0,
    line: 0,
    privateValues: new Set(),
    sentPrivate: new Set(),
  };
}

const PRIVATE_NEEDLES: readonly Buffer[] = [...PRIVATE_KEYS].map((k) => Buffer.from(`"${k}"`));

/** Learns account values from records whose bytes mention a private key (design.md §6). */
function learnPrivate(state: FileState, chunk: LineChunk): void {
  const buf = Buffer.from(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
  if (!PRIVATE_NEEDLES.some((n) => buf.includes(n))) return;
  for (const r of chunk.records) {
    if (r.json !== undefined) privateValues(r.json, state.privateValues);
  }
}

function rawChunksOf(
  chunk: LineChunk,
  fromOffset: number,
  fromLine: number,
  fileId: number,
): RawChunk[] {
  if (chunk.endOffset <= fromOffset) return [];
  const skip = Math.max(0, fromOffset - chunk.startOffset);
  const startLine = skip > 0 ? fromLine : chunk.startLine;
  return [
    {
      fileId,
      startOffset: chunk.startOffset + skip,
      endOffset: chunk.endOffset,
      startLine,
      lineCount: chunk.endLine - startLine,
      data: skip > 0 ? chunk.bytes.slice(skip) : chunk.bytes,
    },
  ];
}

/** Ingests whatever is new in `file`; never throws for per-file problems (architecture.md §7). */
export async function ingestFile(
  deps: FileTaskDeps,
  file: DiscoveredFile,
): Promise<FileTaskResult> {
  const adapter = (deps.adapters ?? DEFAULT_ADAPTERS).find((a) => a.matches(file));
  if (!adapter) return { outcome: 'skipped', batches: 0, lines: 0 };
  let sessionId: SessionId;
  try {
    sessionId = sessionIdForFile(file);
  } catch (e) {
    return { outcome: 'skipped', batches: 0, lines: 0, error: String(e) };
  }
  const repo = deps.repo;
  const now = deps.now ?? Date.now;
  const stat = await statFile(file.path);
  let cp = await repo.getFileCheckpoint(file.path);
  if (!stat) {
    if (cp && cp.status !== 'missing') {
      await repo.markFileMissing(cp.fileId);
      return { outcome: 'missing', fileId: cp.fileId, sessionId, batches: 0, lines: 0 };
    }
    return { outcome: 'skipped', batches: 0, lines: 0 };
  }
  if (!cp) {
    const nativeSessionId = nativeIdForFile(file);
    cp = await repo.ensureFile({
      agent: file.agent,
      rootPath: file.rootPath,
      path: file.path,
      role: file.role,
      codec: file.codec,
      ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    });
  }
  const fileId = cp.fileId;
  const reappeared = cp.status === 'missing';
  if (reappeared) {
    // The file is back: it is no longer missing, so it does not block its own rebuild (only
    // *other* missing files of the session do).
    await repo.commitBatch(emptyBatch({ fileId, status: 'active' }));
    cp = { ...cp, status: 'active', missingSince: null };
  }
  const stale = cp.committedOffset > 0 && cp.adapterVersion !== adapter.version;
  // Cheap check first (no hashing): same dev/ino/size/mtime → nothing to do. Errored files are
  // retried only once their stat changes (architecture.md §7).
  // An errored file is also retried once per process (the coordinator passes `retried`), so a
  // file of a finished session that failed is not stuck forever.
  const retryError =
    cp.status === 'error' && deps.retried !== undefined && !deps.retried.has(file.path);
  if (cp.status === 'error') deps.retried?.add(file.path);
  if (
    !stale &&
    !reappeared &&
    !retryError &&
    (cp.status === 'active' || cp.status === 'error') &&
    statUnchanged(cp, stat)
  ) {
    return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
  }
  try {
    // Hash the same prefix the checkpoint hashed (≤ 4 KiB of the committed bytes), so appends
    // to a short file do not look like a rewrite.
    const head = await headHash(file.path, Math.min(stat.size, cp.committedOffset));
    const tail = await tailFingerprint(file.path, cp.committedOffset);
    const change = classifyFileChange(cp, stat, { headHash: head, tailFp: tail });
    if (change === 'unchanged' && !stale && !reappeared && cp.status !== 'error') {
      return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
    }
    if (
      change === 'appended' &&
      !stale &&
      cp.status === 'active' &&
      !(await hasCompleteLine(file.path, cp.committedOffset, stat.size))
    ) {
      // Only a partial line was added (or the file was merely touched): record the stat, so
      // the next poll is cheap, without re-parsing or touching any rows.
      await repo.commitBatch(
        emptyBatch({
          fileId,
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          lastIngestAt: now(),
        }),
      );
      return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
    }
    let rebuilt = false;
    if (change === 'rewritten' || stale) {
      try {
        // A rewrite invalidates the file's raw archive; an adapter upgrade keeps it.
        await repo.rebuildSession(
          sessionId,
          change === 'rewritten' ? { discardRawOf: fileId } : undefined,
        );
      } catch (e) {
        if (!(e instanceof SourceMissingError)) throw e;
        return { outcome: 'skipped', fileId, sessionId, batches: 0, lines: 0, error: e.message };
      }
      deps.cache?.delete(file.path);
      cp = (await repo.getFileCheckpoint(file.path)) ?? cp;
      rebuilt = true;
    }
    const r = await run(deps, adapter, file, cp, sessionId, stat, now);
    return { ...r, outcome: rebuilt ? 'rebuilt' : 'ingested', fileId, sessionId };
  } catch (e) {
    deps.cache?.delete(file.path);
    const message = e instanceof Error ? e.message : String(e);
    try {
      // Record the stat too, so the file is retried only after it changes.
      await repo.commitBatch(
        emptyBatch({
          fileId,
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          status: 'error',
          lastError: message.slice(0, 2000),
          lastIngestAt: now(),
        }),
      );
    } catch {
      // the store itself is failing; the coordinator reports the original error
    }
    return { outcome: 'error', fileId, sessionId, batches: 0, lines: 0, error: message };
  }
}

async function run(
  deps: FileTaskDeps,
  adapter: Adapter,
  file: DiscoveredFile,
  cp: FileCheckpoint,
  sessionId: SessionId,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  now: () => number,
): Promise<{ batches: number; lines: number }> {
  const repo = deps.repo;
  const fileId = cp.fileId;
  const archiveRaw = adapter.agent === 'claude-code';
  const status = deps.statusFor?.(file, sessionId) ?? 'ended';

  // A cached state continues where it stopped: at the committed end (its flush emitted nothing,
  // so no rows depend on a premature flush) or at the resume point.
  let state = deps.cache?.get(file.path);
  const cached =
    state !== undefined &&
    state.fileId === fileId &&
    state.adapterVersion === adapter.version &&
    (state.offset === cp.committedOffset || state.offset === cp.resumeOffset);
  if (!state || !cached) {
    state = newState(file, adapter, fileId, sessionId);
    if (cp.resumeOffset > 0) {
      for await (const chunk of readLines(file.path, {
        fileId,
        offset: 0,
        line: 0,
        end: cp.resumeOffset,
        ...(deps.chunkSize !== undefined ? { chunkSize: deps.chunkSize } : {}),
      })) {
        learnPrivate(state, chunk);
        for (const r of chunk.records) state.assembler.apply(state.parser.push(r));
      }
      state.assembler.drain(); // dry replay: rows already committed; re-baseline the stats
      state.offset = cp.resumeOffset;
      state.line = cp.resumeLine;
    }
  }
  deps.cache?.delete(file.path);
  state.assembler.status = status;

  const batcher = new Batcher(deps.limits, now);
  let parseErrors = 0;
  let firstErrorLine: number | undefined;
  let batches = 0;
  let lines = 0;
  let first = true;
  let pending: { chunks: RawChunk[]; end: number; endLine: number } | null = null;
  const truncateFrom = state.offset < cp.committedOffset ? state.offset : undefined;

  const commit = async (final: boolean): Promise<void> => {
    if (!pending) return;
    const safe = state.parser.safePoint();
    const rows = state.assembler.drain();
    const last = final
      ? { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
      : { size: pending.end, mtimeMs: null, ctimeMs: null };
    const batch: IngestBatch = {
      ...emptyBatch({
        fileId,
        dev: stat.dev,
        ino: stat.ino,
        size: last.size,
        mtimeMs: last.mtimeMs,
        ctimeMs: last.ctimeMs,
        headHash: await headHash(file.path, pending.end),
        committedOffset: pending.end,
        committedLine: pending.endLine,
        resumeOffset: Math.min(safe.offset, pending.end),
        resumeLine: Math.min(safe.line, pending.endLine),
        tailFp: await tailFingerprint(file.path, pending.end),
        adapterVersion: adapter.version,
        status: 'active',
        lastError:
          parseErrors > 0
            ? `${parseErrors} unparsable line(s), first at line ${firstErrorLine}`
            : null,
        lastIngestAt: now(),
      }),
      ...rows,
      rawChunks: archiveRaw ? pending.chunks : [],
      sessionFiles: [{ sessionId, fileId, ord: 0 }],
      ...(first && truncateFrom !== undefined ? { truncateFrom } : {}),
    };
    const fresh = [...state.privateValues].filter((v) => !state.sentPrivate.has(v));
    if (fresh.length > 0) batch.privateValues = fresh;
    first = false;
    const changes = await repo.commitBatch(batch);
    for (const v of fresh) state.sentPrivate.add(v);
    deps.onChanges?.(changes);
    batches++;
    pending = null;
    batcher.reset();
  };

  for await (const chunk of readLines(file.path, {
    fileId,
    offset: state.offset,
    line: state.line,
    chunkSize: deps.chunkSize ?? RAW_CHUNK_BYTES,
  })) {
    pending ??= { chunks: [], end: chunk.startOffset, endLine: chunk.startLine };
    learnPrivate(state, chunk);
    for (const r of chunk.records as RawRecord[]) {
      if (r.parseError !== undefined) {
        parseErrors++;
        firstErrorLine ??= r.line;
      }
      state.assembler.apply(state.parser.push(r));
    }
    lines += chunk.records.length;
    pending.chunks.push(...rawChunksOf(chunk, cp.committedOffset, cp.committedLine, fileId));
    pending.end = chunk.endOffset;
    pending.endLine = chunk.endLine;
    state.offset = chunk.endOffset;
    state.line = chunk.endLine;
    if (batcher.add(chunk.records.length, chunk.bytes.length)) await commit(false);
  }
  const flushed = state.parser.flush();
  state.assembler.apply(flushed);
  // The last batch records the file's stat, so an unchanged file is skipped next time.
  pending ??= { chunks: [], end: state.offset, endLine: state.line };
  await commit(true);
  // Reusable when the flush did not emit provisional events (always true for Claude Code), or
  // when the parser stands at a safe point; otherwise the next run replays from resume_offset.
  if (flushed.length === 0 || state.parser.safePoint().offset === state.offset) {
    deps.cache?.set(file.path, state);
  }
  return { batches, lines };
}
