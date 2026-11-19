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
 *
 * `.jsonl.zst` files (Codex) are decoded as a stream once their stat changes (a probe pass over
 * the committed prefix when there is one, then the parse pass); offsets, fingerprints and line
 * numbers are those of the decompressed bytes (design.md §5.4). A `.zst` is immutable once
 * written, so an unchanged stat never decodes it again.
 */
import { claudeCodeAdapter } from '@agent-observer/adapter-claude-code';
import { codexAdapter } from '@agent-observer/adapter-codex';
import {
  type Adapter,
  claudeSessionId,
  claudeSubagentSessionId,
  codexSessionId,
  type DiscoveredFile,
  type IngestOutcome,
  type Parser,
  PRIVATE_KEYS,
  privateValues,
  type RawRecord,
  type SessionId,
  type SessionStatus,
} from '@agent-observer/model';
import {
  classifyClaudePath,
  classifyCodexPath,
  classifyFileChange,
  hasCompleteLine,
  headHash,
  headHashOf,
  type LineChunk,
  linesFromBytes,
  openOf,
  type ReadOptions,
  readLines,
  statFile,
  statUnchanged,
  tailFingerprint,
  tailFingerprintOf,
  ZstdLines,
  zstdContentSize,
  zstdProbe,
} from '@agent-observer/source';
import {
  type ChangeSet,
  emptyBatch,
  type FileCheckpoint,
  type FileRegistration,
  IMPORT_CHANGED_ERROR,
  type IngestBatch,
  type IngestRepository,
  type RawChunk,
  type SessionRowCounts,
  SourceMissingError,
} from '@agent-observer/storage';
import { type AssembledRows, Assembler } from './assembler';
import { Batcher, type BatchLimits } from './batcher';

export { IMPORT_CHANGED_ERROR };

export const RAW_CHUNK_BYTES: number = 512 * 1024;

/** Adapters used when none are given. */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [claudeCodeAdapter, codexAdapter];

/** Session a file belongs to, derived from its name (Claude) or id (Codex). */
export function sessionIdForFile(file: DiscoveredFile): SessionId {
  const native = file.nativeSessionId;
  if (!native) throw new Error(`no session id for ${file.path}`);
  if (file.agent === 'codex') return codexSessionId(native);
  return file.role === 'subagent' && file.subagentId
    ? claudeSubagentSessionId(native, file.subagentId)
    : claudeSessionId(native);
}

/**
 * The `DiscoveredFile` a registered file stands for. A file under a configured root is
 * classified by its path, as discovery does; an imported file (any location, any name) by what
 * was recorded when it was recognised: agent, role, codec and `native_session_id`
 * (`<session>/agent-<id>` for a Claude subagent). Null when it is not a session file.
 */
export function fileOfCheckpoint(cp: FileCheckpoint): DiscoveredFile | null {
  if (!cp.imported) {
    return cp.agent === 'codex'
      ? classifyCodexPath(cp.rootPath, cp.path)
      : classifyClaudePath(cp.rootPath, cp.path);
  }
  const [native, subagentId] = (cp.nativeSessionId ?? '').split('/agent-');
  if (!native) return null;
  return {
    agent: cp.agent,
    path: cp.path,
    rootPath: cp.rootPath,
    imported: true,
    role: cp.role,
    codec: cp.codec,
    nativeSessionId: native,
    ...(subagentId ? { subagentId } : {}),
  };
}

/** What `ensureFile` needs to register `file`. */
export function registrationOf(file: DiscoveredFile): FileRegistration {
  const nativeSessionId = nativeIdForFile(file);
  return {
    agent: file.agent,
    rootPath: file.rootPath,
    path: file.path,
    role: file.role,
    codec: file.codec,
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    ...(file.imported ? { imported: true } : {}),
  };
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
  /** A vanished file has no bytes to replay if its final commit fails. */
  vanishedBatch?: IngestBatch;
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
   * An explicit import: an imported file whose content was rewritten replaces its session
   * (a scan refuses it; see `IMPORT_CHANGED_ERROR`).
   */
  allowImportedRewrite?: boolean;
  /**
   * Paths whose `error` status was already retried by this process. When given, an errored file
   * is retried once even if its stat did not change; without it only a stat change retries.
   */
  retried?: Set<string>;
}

export type FileTaskOutcome = IngestOutcome;

/**
 * `lastError` of a file that crashed the ingest worker (design.md §5.4). Such a file is not
 * retried at process start, only once its stat changes.
 */
export const WORKER_CRASH_ERROR = 'too large / crashed the ingest worker';

export interface FileTaskResult {
  outcome: FileTaskOutcome;
  fileId?: number;
  sessionId?: SessionId;
  batches: number;
  lines: number;
  error?: string;
  /**
   * The file was looked at again without a new byte, to flush as final what its parser may
   * have held back (its session ended since the last read; design.md §5.4 step 3). Whether
   * that wrote anything is the outcome: `ingested`, or `unchanged` when nothing was due.
   */
  finalFlush?: boolean;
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
  const parser = adapter.createParser({
    file,
    fileId,
    sessionId,
    startOffset: 0,
    startLine: 0,
  });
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

/**
 * Quoted prefixes that every private key starts with (checked by a test): 7 scans of a chunk
 * instead of 18 for the common case where none occurs; `"user` alone would match every
 * `"role":"user"`, hence `"userE` / `"user_e`.
 */
export const PRIVATE_PREFIXES: readonly string[] = [
  '"creator',
  '"organization',
  '"account',
  '"email',
  '"userE',
  '"user_e',
  '"oauth',
];
const PREFIX_NEEDLES: readonly Buffer[] = PRIVATE_PREFIXES.map((p) => Buffer.from(p));

/** Learns account values from records whose bytes mention a private key (design.md §6). */
function learnPrivate(state: FileState, chunk: LineChunk): void {
  const buf = Buffer.from(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
  if (!PREFIX_NEEDLES.some((n) => buf.includes(n))) return;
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

/**
 * A checkpoint without `ctime_ms` (written before migration 0004, or by a path that did not
 * record it) matches any ctime in `statUnchanged`; record the current one so later chmod-only
 * changes are noticed. Checkpoint-only: no rows, no revision bump.
 */
async function recordMissingCtime(
  repo: IngestRepository,
  cp: FileCheckpoint,
  stat: { ctimeMs: number },
): Promise<void> {
  if (cp.ctimeMs !== null) return;
  await repo.commitBatch(emptyBatch({ fileId: cp.fileId, ctimeMs: stat.ctimeMs }));
}

/**
 * True when the file's last flush was not final: an adapter that holds output back, and a
 * checkpoint whose mtime was not recorded (the session was live at that read, or the run was
 * interrupted before its last batch). Such a file is not skipped by its stat.
 */
export function notFinal(adapter: Pick<Adapter, 'holdsBack'>, cp: FileCheckpoint): boolean {
  return adapter.holdsBack === true && cp.committedOffset > 0 && cp.mtimeMs === null;
}

/**
 * The mtime a checkpoint gets when its file was flushed as final after it vanished: the flush
 * happened, the file's last stat is not known. It is not null (the checkpoint no longer reads
 * as "not flushed as final") and matches no real file, so a file that comes back at the path
 * is compared by content.
 */
export const FLUSHED_GONE_MTIME = 0;

function isPruned(session: SessionRowCounts | null): boolean {
  return session?.status === 'pruned';
}

/**
 * A file that vanished while its parser still held output back (its session was live): what
 * the cached parser has is written before the file is marked missing, as a final flush would
 * have written it, and the checkpoint says so (it no longer reads as "not flushed as final":
 * should the file come back, nothing is flushed a second time). Only the process that read
 * the file can do this; after a restart the bytes are gone. Returns whether rows were written.
 */
export async function flushVanished(
  deps: Pick<FileTaskDeps, 'repo' | 'onChanges' | 'now'>,
  cp: FileCheckpoint,
  state: FileState,
  sessionId: SessionId,
): Promise<boolean> {
  if (state.fileId !== cp.fileId || state.offset !== cp.committedOffset) return false;
  if (isPruned(await deps.repo.sessionRowCounts(sessionId))) return false;
  if (!state.vanishedBatch) {
    const flushed = state.parser.flush(true);
    const done = { fileId: cp.fileId, mtimeMs: FLUSHED_GONE_MTIME };
    if (flushed.length === 0) {
      if (cp.mtimeMs === null) await deps.repo.commitBatch(emptyBatch(done));
      return false;
    }
    state.assembler.apply(flushed);
    state.vanishedBatch = {
      ...emptyBatch({ ...done, lastIngestAt: (deps.now ?? Date.now)() }),
      ...state.assembler.drain(),
      sessionFiles: [{ sessionId, fileId: cp.fileId, ord: 0 }],
    };
  }
  const changes = await deps.repo.commitBatch(state.vanishedBatch);
  delete state.vanishedBatch;
  deps.onChanges?.(changes);
  return true;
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
  // Every open of the file goes through `openSourceFile` (source/open.ts): a path that is no
  // longer a regular file (or, imported, no longer its own real path) reads as missing.
  const src = openOf(file);
  const stat = await statFile(file.path, src);
  let cp = await repo.getFileCheckpoint(file.path);
  if (!stat) {
    if (cp && cp.status !== 'missing') {
      // What its parser was still holding back (the session was live) is written first: this
      // is the path a file-watch event takes, and it usually comes before the next scan.
      const held = deps.cache?.get(file.path);
      try {
        if (held) await flushVanished(deps, cp, held, sessionId);
        deps.cache?.delete(file.path);
        await repo.markFileMissing(cp.fileId);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { outcome: 'error', fileId: cp.fileId, sessionId, batches: 0, lines: 0, error };
      }
      return { outcome: 'missing', fileId: cp.fileId, sessionId, batches: 0, lines: 0 };
    }
    return { outcome: 'skipped', batches: 0, lines: 0 };
  }
  if (!cp) cp = await repo.ensureFile(registrationOf(file));
  const fileId = cp.fileId;
  if (
    cp.status === 'missing' &&
    cp.lastError === IMPORT_CHANGED_ERROR &&
    !deps.allowImportedRewrite &&
    statUnchanged(cp, stat)
  ) {
    // The bytes a scan already refused (see below): still not the imported file.
    return { outcome: 'missing', fileId, sessionId, batches: 0, lines: 0 };
  }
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
    cp.status === 'error' &&
    cp.lastError !== WORKER_CRASH_ERROR &&
    deps.retried !== undefined &&
    !deps.retried.has(file.path);
  if (cp.status === 'error') deps.retried?.add(file.path);
  if (
    !stale &&
    !reappeared &&
    !retryError &&
    (cp.status === 'active' || cp.status === 'error') &&
    statUnchanged(cp, stat)
  ) {
    await recordMissingCtime(repo, cp, stat);
    return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
  }
  try {
    // `.zst`: the decompressed stream stands in for the file; `size` is the decompressed
    // length for classification, while the checkpoint keeps the on-disk stat for
    // `statUnchanged`. With a committed prefix, a probe pass streams it for the fingerprints.
    const zst = file.codec === 'zstd';
    const probe = !zst
      ? undefined
      : cp.committedOffset > 0
        ? await zstdProbe(file.path, cp.committedOffset, src)
        : {
            size: (await zstdContentSize(file.path, src)) ?? 0,
            headHash: null,
            tailFp: null,
            lineAfter: true,
          };
    const size = probe ? probe.size : stat.size;
    // Hash the same prefix the checkpoint hashed (≤ 4 KiB of the committed bytes), so appends
    // to a short file do not look like a rewrite.
    const head = probe
      ? probe.headHash
      : await headHash(file.path, Math.min(stat.size, cp.committedOffset), src);
    const tail = probe ? probe.tailFp : await tailFingerprint(file.path, cp.committedOffset, src);
    const change = classifyFileChange(
      // A compressed file's stored size is its on-disk size; compare prefixes only.
      probe ? { ...cp, size: -1, mtimeMs: null } : cp,
      { ...stat, size },
      { headHash: head, tailFp: tail },
    );
    if (change === 'unchanged' && !stale && !reappeared && cp.status !== 'error') {
      await recordMissingCtime(repo, cp, stat);
      return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
    }
    if (
      change === 'appended' &&
      !stale &&
      cp.status === 'active' &&
      !(probe
        ? probe.lineAfter
        : await hasCompleteLine(file.path, cp.committedOffset, stat.size, src))
    ) {
      // Nothing new to read. A file whose last flush was not final (its session was live; an
      // adapter that holds output back) stays as it is while the session is still live, and
      // is flushed as final now that it has ended: no byte was added, but what the parser
      // kept for a possible append is due (design.md §5.4 step 3).
      if (notFinal(adapter, cp)) {
        if ((deps.statusFor?.(file, sessionId) ?? 'ended') === 'live') {
          // Still the same content (the fingerprints matched), possibly as another file (an
          // editor's rename-replace) or with a half line more: the checkpoint follows the
          // file's identity, so its raw records stay readable. The mtime stays unrecorded
          // (the "not final" mark).
          if (cp.dev !== stat.dev || cp.ino !== stat.ino || cp.size !== stat.size) {
            await repo.commitBatch(
              emptyBatch({
                fileId,
                dev: stat.dev,
                ino: stat.ino,
                size: stat.size,
                ctimeMs: stat.ctimeMs,
              }),
            );
          }
          return { outcome: 'unchanged', fileId, sessionId, batches: 0, lines: 0 };
        }
        const r = await finalize(deps, adapter, file, cp, sessionId, stat, now, () =>
          zst ? new ZstdLines(file.path, src) : undefined,
        );
        return { ...r, fileId, sessionId, finalFlush: true };
      }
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
    if (change === 'rewritten' && file.imported && !deps.allowImportedRewrite) {
      // An imported file is not followed: when its path comes to hold other bytes (the prefix
      // that was imported is gone), a scan does not take them as "the same file" and rebuild
      // the session from them. The registration reads as missing (rows and archive kept); the
      // stat is recorded so the same bytes are not looked at again. Only an explicit import
      // of the path replaces the session (design.md §5.4 step 8).
      await repo.markFileMissing(fileId);
      await repo.commitBatch(
        emptyBatch({
          fileId,
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          lastError: IMPORT_CHANGED_ERROR,
        }),
      );
      return {
        outcome: 'missing',
        fileId,
        sessionId,
        batches: 0,
        lines: 0,
        error: IMPORT_CHANGED_ERROR,
      };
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
    const r = await run(
      deps,
      adapter,
      file,
      cp,
      sessionId,
      stat,
      now,
      undefined,
      zst ? new ZstdLines(file.path, src) : undefined,
    );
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

const COUNTED_KINDS = ['turns', 'steps', 'contentBlocks', 'toolCalls', 'compactions'] as const;
type RowCounts = Omit<SessionRowCounts, 'status'>;

/**
 * Counts the rows of successive drains without keeping them. A row is dirty from the moment it
 * is made and the seqs of a kind only grow, so a seq above the highest one seen is a new row
 * and any other is a row drained again.
 */
class RowTally {
  readonly counts: RowCounts = {
    turns: 0,
    steps: 0,
    contentBlocks: 0,
    toolCalls: 0,
    compactions: 0,
  };
  readonly #top: RowCounts = {
    turns: -1,
    steps: -1,
    contentBlocks: -1,
    toolCalls: -1,
    compactions: -1,
  };

  /** Whether this drain added a row that earlier drains did not contain. */
  add(rows: AssembledRows): boolean {
    let added = false;
    for (const kind of COUNTED_KINDS) {
      for (const { seq } of rows[kind]) {
        if (seq <= this.#top[kind]) continue;
        this.#top[kind] = seq;
        this.counts[kind]++;
        added = true;
      }
    }
    return added;
  }
}

/**
 * Feeds a committed prefix to a state that writes nothing. The rows are drained per chunk and
 * dropped (after `onRows` saw them), so what this holds does not grow with the rows of the file.
 */
async function replayDry(
  state: FileState,
  chunks: AsyncIterable<LineChunk> | Iterable<LineChunk>,
  onRows?: (rows: AssembledRows) => void,
): Promise<void> {
  for await (const chunk of chunks) {
    learnPrivate(state, chunk);
    for (const r of chunk.records) state.assembler.apply(state.parser.push(r));
    const rows = state.assembler.drain();
    onRows?.(rows);
  }
}

/**
 * The final flush of a file that got no new byte (design.md §5.4 step 3): its session ended
 * after a read that was not final, so what the parser held back is due. Nothing is written
 * that is not new:
 *
 * - a pruned session is left as it is (only new bytes or a rebuild take a session out of
 *   `pruned`): the stat is recorded and that is all;
 * - when the flush has nothing to emit, only the stat is recorded (the coordinator then sets
 *   the status, as for any unchanged file);
 * - with the parser of this process (cached, standing at the committed end, never flushed as
 *   final) the store holds exactly what that parser has emitted: the flush's rows are
 *   written, nothing else is touched;
 * - without it (a restart, a scan in another process, a file that vanished and came back),
 *   the checkpoint alone does not prove what the store holds, whatever it was meant to say.
 *   So the store is asked: the committed bytes are replayed dry and flushed, which gives the
 *   rows of a single pass (counted as they go by, never kept: the rows do not accumulate
 *   in the worker's heap). Matching counts prove the final batch was written only if it
 *   added a row. Otherwise replay from the resume point to replace the uncertain tail.
 */
async function finalize(
  deps: FileTaskDeps,
  adapter: Adapter,
  file: DiscoveredFile,
  cp: FileCheckpoint,
  sessionId: SessionId,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  now: () => number,
  zstOf: () => ZstdLines | undefined,
): Promise<{ outcome: FileTaskOutcome; batches: number; lines: number }> {
  const repo = deps.repo;
  const fileId = cp.fileId;
  const seen = {
    fileId,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
  const nothing = async () => {
    await repo.commitBatch(emptyBatch(seen));
    return { outcome: 'unchanged' as const, batches: 0, lines: 0 };
  };
  const have = await repo.sessionRowCounts(sessionId);
  if (isPruned(have)) {
    deps.cache?.delete(file.path);
    return nothing();
  }
  let state = deps.cache?.get(file.path);
  const cached =
    state !== undefined &&
    state.fileId === fileId &&
    !state.vanishedBatch &&
    state.adapterVersion === adapter.version &&
    state.offset === cp.committedOffset;
  // Rows a parser that never flushed gives for the committed bytes (when replayed here).
  const tally = new RowTally();
  if (!state || !cached) {
    state = newState(file, adapter, fileId, sessionId);
    const zst = zstOf();
    const o = {
      fileId,
      offset: 0,
      line: 0,
      end: cp.committedOffset,
      ...(deps.chunkSize !== undefined ? { chunkSize: deps.chunkSize } : {}),
    };
    await replayDry(
      state,
      zst ? zst.lines(o) : readLines(file.path, { ...o, exact: file.imported === true }),
      (r) => tally.add(r), // dry: these rows are (or should be) committed
    );
    state.offset = cp.committedOffset;
    state.line = cp.committedLine;
  }
  deps.cache?.delete(file.path);
  state.assembler.status = deps.statusFor?.(file, sessionId) ?? 'ended';
  const flushed = state.parser.flush(true);
  if (flushed.length === 0) return nothing();
  state.assembler.apply(flushed);
  const rows = state.assembler.drain();
  // Only this process's own parser is proof that the store has no row of this flush yet.
  if (!cached) {
    // Only a new seq can witness that the whole final batch was committed. A repeated
    // response id can update usage and timestamps without adding any row.
    const addsRow = tally.add(rows);
    const complete = have !== null && COUNTED_KINDS.every((k) => have[k] === tally.counts[k]);
    if (addsRow && complete) return nothing();
    // The tail is missing or may hold stale fields: from the resume point, as without a cache. The
    // re-import builds its own state; the replay's is not kept alive next to it.
    state = undefined;
    const r = await run(deps, adapter, file, cp, sessionId, stat, now, undefined, zstOf());
    return { ...r, outcome: 'ingested' };
  }
  const safe = state.parser.safePoint();
  const batch: IngestBatch = {
    ...emptyBatch({
      ...seen,
      resumeOffset: Math.min(safe.offset, cp.committedOffset),
      resumeLine: Math.min(safe.line, cp.committedLine),
      lastIngestAt: now(),
    }),
    ...rows,
    sessionFiles: [{ sessionId, fileId, ord: 0 }],
  };
  const fresh = [...state.privateValues].filter((v) => !state.sentPrivate.has(v));
  if (fresh.length > 0) batch.privateValues = fresh;
  const changes = await repo.commitBatch(batch);
  deps.onChanges?.(changes);
  for (const v of fresh) state.sentPrivate.add(v);
  // Still usable when it stands at a safe point (nothing provisional was emitted past it).
  if (safe.offset === state.offset) deps.cache?.set(file.path, state);
  return { outcome: 'ingested', batches: 1, lines: 0 };
}

async function run(
  deps: FileTaskDeps,
  adapter: Adapter,
  file: DiscoveredFile,
  cp: FileCheckpoint,
  sessionId: SessionId,
  stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
  now: () => number,
  /** Re-import from the raw archive (the source file is gone) instead of reading the file. */
  archive?: Uint8Array,
  /** A `.zst` file, decoded as a stream (one pass per read). */
  zst?: ZstdLines,
): Promise<{ batches: number; lines: number }> {
  const repo = deps.repo;
  const fileId = cp.fileId;
  // design.md §5.3: only Claude Code sources keep a raw archive (Codex keeps blobs only).
  const archiveRaw = adapter.agent === 'claude-code' && archive === undefined;
  const mem = archive;
  const lines$ = (o: ReadOptions): AsyncIterable<LineChunk> | Iterable<LineChunk> =>
    mem
      ? linesFromBytes(mem, o)
      : zst
        ? zst.lines(o)
        : readLines(file.path, { ...o, exact: file.imported === true });
  const head = async (end: number) =>
    mem ? headHashOf(mem, end) : zst ? zst.headHash(end) : headHash(file.path, end, openOf(file));
  const tail = async (end: number) =>
    mem
      ? tailFingerprintOf(mem, end)
      : zst
        ? zst.tailFp(end)
        : tailFingerprint(file.path, end, openOf(file));
  // An archive replay keeps the session `source_missing` from its first batch on.
  const status: SessionStatus = archive
    ? 'source_missing'
    : (deps.statusFor?.(file, sessionId) ?? 'ended');

  // A cached state continues where it stopped: at the committed end (its flush emitted nothing,
  // so no rows depend on a premature flush) or at the resume point.
  let state = deps.cache?.get(file.path);
  const cached =
    state !== undefined &&
    state.fileId === fileId &&
    !state.vanishedBatch &&
    state.adapterVersion === adapter.version &&
    (state.offset === cp.committedOffset || state.offset === cp.resumeOffset);
  if (!state || !cached) {
    state = newState(file, adapter, fileId, sessionId);
    if (cp.resumeOffset > 0) {
      // Rows already committed: draining discards them and re-baselines the stats.
      await replayDry(
        state,
        lines$({
          fileId,
          offset: 0,
          line: 0,
          end: cp.resumeOffset,
          ...(deps.chunkSize !== undefined ? { chunkSize: deps.chunkSize } : {}),
        }),
      );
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

  // Whether this read ends the file for good is decided now, not when the parser was made:
  // only a session that is live may still write to it.
  const final = status !== 'live';
  const commit = async (lastBatch: boolean): Promise<void> => {
    if (!pending) return;
    const safe = state.parser.safePoint();
    const rows = state.assembler.drain();
    // The file's stat is recorded with the last batch, so an unchanged file is skipped next
    // time. Not its mtime when the parser may still hold something back (the session is
    // live): the checkpoint then reads as "not flushed as final" (`notFinal`), and the scan
    // that finds the session ended flushes it, with or without another byte.
    const last = lastBatch
      ? {
          size: stat.size,
          mtimeMs: adapter.holdsBack && !final && pending.end > 0 ? null : stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
        }
      : { size: pending.end, mtimeMs: null, ctimeMs: null };
    const batch: IngestBatch = {
      ...emptyBatch({
        fileId,
        dev: stat.dev,
        ino: stat.ino,
        size: last.size,
        mtimeMs: last.mtimeMs,
        ctimeMs: last.ctimeMs,
        headHash: await head(pending.end),
        committedOffset: pending.end,
        committedLine: pending.endLine,
        resumeOffset: Math.min(safe.offset, pending.end),
        resumeLine: Math.min(safe.line, pending.endLine),
        tailFp: await tail(pending.end),
        // An archive replay stays stale (version 0) until its last batch: if it is interrupted,
        // the next start sees an outdated missing file and replays the archive again.
        adapterVersion: archive && !lastBatch ? 0 : adapter.version,
        status: archive ? 'missing' : 'active',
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

  for await (const chunk of lines$({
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
  const flushed = state.parser.flush(final);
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

/**
 * Re-imports a session whose source files are gone from the raw archive (design.md §5.4 step 6),
 * e.g. after an adapter upgrade. Every file of the session must be a Claude file whose archive
 * covers `[0, committed_offset)` without a gap; otherwise `SourceMissingError` is thrown and
 * nothing changes. Files that still exist are re-read from disk as usual.
 */
export async function rebuildFromArchive(
  deps: FileTaskDeps,
  sessionId: SessionId,
): Promise<FileTaskResult[]> {
  const repo = deps.repo;
  const now = deps.now ?? Date.now;
  const adapters = deps.adapters ?? DEFAULT_ADAPTERS;
  const files: {
    cp: FileCheckpoint;
    file: DiscoveredFile;
    adapter: Adapter;
    bytes?: Uint8Array;
  }[] = [];
  for (const cp of await repo.listFiles({ agent: 'claude-code' })) {
    if (cp.status === 'superseded') continue;
    const file = fileOfCheckpoint(cp);
    if (!file) continue;
    let id: SessionId;
    try {
      id = sessionIdForFile(file);
    } catch {
      continue;
    }
    if (id !== sessionId) continue;
    const adapter = adapters.find((a) => a.matches(file));
    if (!adapter) continue;
    if (cp.status !== 'missing') {
      files.push({ cp, file, adapter });
      continue;
    }
    const bytes = await repo.readRawArchive(cp.fileId);
    if (!bytes) throw new SourceMissingError(sessionId, [cp.path], 'archive_gap');
    files.push({ cp, file, adapter, bytes });
  }
  if (!files.some((f) => f.bytes)) throw new SourceMissingError(sessionId, [], 'no_archive');
  await repo.rebuildSession(sessionId, { fromArchive: true });
  const out: FileTaskResult[] = [];
  for (const f of files) {
    deps.cache?.delete(f.file.path);
    if (!f.bytes) {
      out.push(await ingestFile(deps, f.file));
      continue;
    }
    const cp = (await repo.getFileCheckpoint(f.file.path)) ?? f.cp;
    const stat = {
      dev: f.cp.dev ?? 0,
      ino: f.cp.ino ?? 0,
      size: f.cp.size,
      mtimeMs: f.cp.mtimeMs ?? 0,
      ctimeMs: f.cp.ctimeMs ?? 0,
    };
    const { cache: _cache, ...uncached } = deps;
    const r = await run(uncached, f.adapter, f.file, cp, sessionId, stat, now, f.bytes);
    // The batches carried the assembler's liveness; the session stays `source_missing`.
    await repo.markFileMissing(cp.fileId);
    out.push({ ...r, outcome: 'rebuilt', fileId: cp.fileId, sessionId });
  }
  return out;
}
