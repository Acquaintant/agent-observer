/**
 * Ingest coordinator (architecture.md §3.6, §5): discovers source files, feeds changed ones to
 * the file task, follows changes (fs.watch + poll) and keeps session liveness up to date. Runs in
 * the ingest worker, which owns the only write connection; it also runs in-thread for tests and
 * `agent-observer ingest --once`.
 */
import type { Adapter, DiscoveredFile, SessionId, SessionStatus } from '@agent-observer/model';
import {
  classifyClaudePath,
  codexLive,
  discoverClaude,
  discoverCodex,
  liveClaudeSessions,
  pickCodexPrimaries,
  SourceWatcher,
  statFile,
  statUnchanged,
  zstdContentSize,
  zstdValidate,
} from '@agent-observer/source';
import {
  type ChangeSet,
  emptyBatch,
  type FileCheckpoint,
  type IngestRepository,
  type PruneReport,
  type RetentionPolicy,
  SourceMissingError,
} from '@agent-observer/storage';
import type { BatchLimits } from './batcher';
import {
  DEFAULT_ADAPTERS,
  type FileState,
  type FileTaskResult,
  ingestFile,
  rebuildFromArchive,
  sessionIdForFile,
  WORKER_CRASH_ERROR,
} from './file-task';
import { Maintenance, type RetentionSchedule } from './retention';

export { WORKER_CRASH_ERROR };

export interface IngestRoots {
  claudeCode: string[];
  codex: string[];
}

export interface IngestProgress {
  phase: 'scan' | 'idle';
  filesDone: number;
  filesTotal: number;
  /** Path being ingested, when any. */
  current?: string;
}

/**
 * A file the ingest host saw crash the worker (out of memory, or twice in a row), at the stat
 * it had then. It is marked `error` and skipped until its stat changes.
 */
export interface QuarantinedFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface CoordinatorOptions {
  repo: IngestRepository;
  roots: IngestRoots;
  /** `~/.claude/sessions` directories (liveness); omit to treat every session as ended. */
  claudeSessionsDirs?: string[];
  adapters?: readonly Adapter[];
  pollIntervalMs?: number;
  limits?: Partial<BatchLimits>;
  onChanges?: (changes: ChangeSet) => void;
  onProgress?: (progress: IngestProgress) => void;
  /** `path` is set for a per-file error (cleared through `onErrorCleared`). */
  onError?: (message: string, path?: string) => void;
  /** A file that failed before ingested cleanly (or was skipped as unchanged after a fix). */
  onErrorCleared?: (path: string) => void;
  /** Files that crashed an earlier worker (set by the ingest host). */
  quarantine?: readonly QuarantinedFile[];
  /** Scheduled retention prune (design.md §5.6); omitted = never automatically. */
  retention?: RetentionSchedule;
  onPrune?: (report: PruneReport) => void;
  /** Search-index backfill progress (rows indexed so far, done). */
  onBackfill?: (progress: { indexed: number; done: boolean }) => void;
}

export interface ScanReport {
  files: number;
  results: FileTaskResult[];
  /** Sessions re-imported from the raw archive by this scan (the startup check, §5.4.6). */
  archiveRebuilt: number;
}

export class Coordinator {
  readonly #opts: CoordinatorOptions;
  readonly #adapters: readonly Adapter[];
  readonly #cache = new Map<string, FileState>();
  /** `.zst` paths decoded successfully in this scan, with the stat they had (`#zstdUsable`). */
  #validated = new Map<string, string>();
  /** Errored files already retried by this process (each is retried once at start). */
  readonly #retried = new Set<string>();
  readonly #known = new Map<string, DiscoveredFile>();
  readonly #status = new Map<SessionId, SessionStatus>();
  #live = new Set<string>();
  /** Last seen mtime per Codex file (Codex liveness is by modification time). */
  readonly #mtimes = new Map<string, number>();
  /** Codex duplicates seen by the last scan (doctor / status). */
  #codexDuplicates = 0;
  /** Registered Codex files by thread id, loaded lazily once per scan. */
  #codexFiles: Map<string, FileCheckpoint[]> | null = null;
  /** Files whose last ingest reported an error to `onError`. */
  readonly #failed = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  #watcher: SourceWatcher | undefined;
  #stopped = false;
  #queuedScan: Promise<ScanReport> | null = null;
  /** The startup check for outdated sessions with missing sources ran (`#rebuildStaleMissing`). */
  #archiveChecked = false;
  /** Codex copies not used this scan because they are shorter than what was imported. */
  #held = new Set<string>();
  /** Decoded lengths of `.zst` copies without a content size (see `#lengthOf`). */
  readonly #decodedLength = new Map<string, { key: string; len: number }>();
  /** `<session>@<adapter version>` archive rebuilds that failed in this process. */
  readonly #archiveFailed = new Set<string>();

  readonly #maintenance: Maintenance;

  constructor(opts: CoordinatorOptions) {
    this.#opts = opts;
    this.#adapters = opts.adapters ?? DEFAULT_ADAPTERS;
    this.#maintenance = new Maintenance(
      {
        enqueue: (fn) => this.#enqueue(fn),
        prune: (p) => opts.repo.prune(p),
        backfill: (n) => opts.repo.backfillSearchIndex(n),
        ...(opts.onPrune ? { onPrune: opts.onPrune } : {}),
        ...(opts.onBackfill ? { onBackfill: opts.onBackfill } : {}),
        onError: (m) => opts.onError?.(m),
      },
      opts.retention,
    );
  }

  /**
   * The server's account values (design.md §6; in memory only): docs are masked with them, and
   * docs written before are remasked in the background.
   */
  setPrivateValues(values: readonly string[]): void {
    this.#opts.repo.setExtraPrivateValues(values);
    this.#maintenance.kick();
  }

  /**
   * Prunes old sessions now, queued behind ingest work (design.md §5.6). Pruned sessions are
   * logged as session changes, which reach the SSE stream like any batch.
   */
  prune(policy: RetentionPolicy): Promise<PruneReport> {
    return this.#maintenance.runPrune(policy);
  }

  /** Serialises work: the coordinator is the single writer. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(fn, fn);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  #statusFor = (file: DiscoveredFile): SessionStatus => {
    if (file.agent === 'codex') {
      const m = this.#mtimes.get(file.path);
      return m !== undefined && codexLive(file.codec, m, Date.now()) ? 'live' : 'ended';
    }
    const native = file.nativeSessionId?.toLowerCase() ?? '';
    const meta = file.meta as { finished?: unknown } | undefined;
    if (file.role === 'subagent' && meta?.finished === true) return 'ended';
    return this.#live.has(native) ? 'live' : 'ended';
  };

  async #refreshLive(): Promise<void> {
    const live = new Set<string>();
    for (const d of this.#opts.claudeSessionsDirs ?? []) {
      for (const id of await liveClaudeSessions(d)) live.add(id);
    }
    this.#live = live;
  }

  /**
   * Claude files, plus one primary file per Codex thread (design.md §5.4): the same thread can
   * exist as `.jsonl`, `.jsonl.zst` and a copy in archived_sessions; only the longest copy is
   * ingested; the others are counted (`codexDuplicates`) and never registered.
   */
  async #discover(): Promise<DiscoveredFile[]> {
    const out: DiscoveredFile[] = [];
    for (const r of this.#opts.roots.claudeCode) out.push(...(await discoverClaude(r)));
    const codex: DiscoveredFile[] = [];
    for (const r of this.#opts.roots.codex) codex.push(...(await discoverCodex(r)));
    let dupes = 0;
    for (const g of await pickCodexPrimaries(codex)) {
      out.push(await this.#chooseCodex(g.candidates));
      dupes += g.others.length;
    }
    this.#codexDuplicates = dupes;
    return out.filter((f) => this.#adapters.some((a) => a.matches(f)));
  }

  /**
   * The first copy of a thread that decodes (design.md §5.4 step 5): a `.zst` that is about to
   * be read (new, or its stat changed) while other copies exist is decoded first; a corrupt or
   * truncated one is marked `error` and the next copy is used, so it never replaces a healthy
   * `.jsonl`. A `.zst` already marked `error` with the same stat is skipped without decoding.
   * The last candidate is always returned (its ingest reports the error).
   */
  async #chooseCodex(candidates: DiscoveredFile[]): Promise<DiscoveredFile> {
    for (let i = 0; i < candidates.length - 1; i++) {
      const c = candidates[i] as DiscoveredFile;
      if (c.codec !== 'zstd') return c;
      if (await this.#zstdUsable(c)) return c;
    }
    return candidates[candidates.length - 1] as DiscoveredFile;
  }

  /** Decodes a `.zst` unless its checkpoint already vouches for this stat; marks failures. */
  async #zstdUsable(f: DiscoveredFile): Promise<boolean> {
    const repo = this.#opts.repo;
    const st = await statFile(f.path);
    if (!st) return false;
    const cp = await repo.getFileCheckpoint(f.path);
    if (cp && statUnchanged(cp, st)) {
      if (cp.status === 'error') return false;
      if (cp.status === 'active') return true;
    }
    // Decoded once per scan at this stat (discovery and `#supersedeCopies` both ask).
    const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    if (this.#validated.get(f.path) === key) return true;
    try {
      await zstdValidate(f.path);
      this.#validated.set(f.path, key);
      return true;
    } catch (e) {
      await this.#markError(f, cp, st, `not used: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** Marks `f` `error` at stat `st` (it is skipped until the stat changes) and reports it. */
  async #markError(
    f: DiscoveredFile,
    cp: FileCheckpoint | null,
    st: NonNullable<Awaited<ReturnType<typeof statFile>>>,
    message: string,
  ): Promise<number> {
    const repo = this.#opts.repo;
    const target =
      cp ??
      (await repo.ensureFile({
        agent: f.agent,
        rootPath: f.rootPath,
        path: f.path,
        role: f.role,
        codec: f.codec,
        ...(f.nativeSessionId !== undefined ? { nativeSessionId: f.nativeSessionId } : {}),
      }));
    await repo.commitBatch(
      emptyBatch({
        fileId: target.fileId,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        status: 'error',
        lastError: message.slice(0, 2000),
        lastIngestAt: Date.now(),
      }),
    );
    this.#opts.onError?.(`${f.path}: ${message}`, f.path);
    this.#failed.add(f.path);
    return target.fileId;
  }

  /**
   * A quarantined file (it crashed an earlier worker) at the same stat: marked `error` instead
   * of being read again. Later scans skip it through the file task (error + same stat).
   */
  async #quarantined(file: DiscoveredFile): Promise<FileTaskResult | null> {
    const q = this.#opts.quarantine?.find((x) => x.path === file.path);
    if (!q || this.#retried.has(file.path)) return null;
    const st = await statFile(file.path);
    if (!st || st.size !== q.size || st.mtimeMs !== Math.trunc(q.mtimeMs)) return null;
    this.#retried.add(file.path);
    const cp = await this.#opts.repo.getFileCheckpoint(file.path);
    const fileId = await this.#markError(file, cp, st, WORKER_CRASH_ERROR);
    return { outcome: 'error', fileId, batches: 0, lines: 0, error: WORKER_CRASH_ERROR };
  }

  /** Number of Codex files that were copies of another file of the same thread (last scan). */
  get codexDuplicates(): number {
    return this.#codexDuplicates;
  }

  /**
   * The primary copy of a Codex thread changed (a `.jsonl` was compressed to `.jsonl.zst`, moved
   * into archived_sessions, or a resumed `.jsonl` outgrew its `.zst`): the ingested copy is
   * superseded by the primary, which inherits its checkpoint. The file task then appends when
   * the primary extends the committed prefix, or rebuilds the session when it does not.
   */
  async #supersedeCopies(primary: DiscoveredFile): Promise<'held' | undefined> {
    const repo = this.#opts.repo;
    const cur = await repo.getFileCheckpoint(primary.path);
    if (cur && cur.status !== 'superseded' && cur.committedOffset > 0) return;
    // Every other registered copy of the thread: still on disk next to the primary, or moved
    // away (renamed into archived_sessions, or the `.jsonl` deleted after compression).
    if (!this.#codexFiles) {
      this.#codexFiles = new Map();
      for (const cp of await repo.listFiles({ agent: 'codex' })) {
        if (!cp.nativeSessionId) continue;
        const list = this.#codexFiles.get(cp.nativeSessionId) ?? [];
        list.push(cp);
        this.#codexFiles.set(cp.nativeSessionId, list);
      }
    }
    const ingested = (this.#codexFiles.get(primary.nativeSessionId ?? '') ?? []).filter(
      (cp) => cp.path !== primary.path && cp.status !== 'superseded' && cp.committedOffset > 0,
    );
    if (ingested.length === 0) return;
    // The ingested copy is gone and what is left is shorter than what was already imported
    // (e.g. an older copy in archived_sessions): keep the derived rows instead of rebuilding
    // from less. The gone file is then marked missing (the session reads `source_missing`);
    // when a copy at least as long reappears it takes over as usual (design.md §5.4 step 5).
    const best = ingested.reduce((a, b) => (b.committedOffset > a.committedOffset ? b : a));
    if (!(await statFile(best.path))) {
      // Checked before decoding for validity: a held copy is not read again while its stat
      // stays the same (a corrupt one is left to the usual check below).
      const len = await this.#lengthOf(primary).catch(() => null);
      if (len !== null && len < best.committedOffset) return 'held';
    }
    // Never move the checkpoint onto a copy that does not decode.
    if (primary.codec === 'zstd' && !(await this.#zstdUsable(primary))) return;
    this.#codexFiles = null;
    const target =
      cur ??
      (await repo.ensureFile({
        agent: primary.agent,
        rootPath: primary.rootPath,
        path: primary.path,
        role: primary.role,
        codec: primary.codec,
        ...(primary.nativeSessionId !== undefined
          ? { nativeSessionId: primary.nativeSessionId }
          : {}),
      }));
    // The copy with the most progress last, so its checkpoint is the one that stays.
    ingested.sort((a, b) => a.committedOffset - b.committedOffset);
    for (const cp of ingested) {
      await repo.markFileSuperseded(cp.fileId, target.fileId);
      this.#cache.delete(cp.path);
      this.#known.delete(cp.path);
    }
  }

  /**
   * Decompressed length of a copy: the stat size of a `.jsonl`, the header's content size of a
   * `.zst`, or (no size in the header) a full decode, cached by (path, size, mtime) for the life
   * of the coordinator so a held copy is not decoded again on every scan.
   */
  async #lengthOf(f: DiscoveredFile): Promise<number> {
    const st = await statFile(f.path);
    if (!st) return 0;
    if (f.codec !== 'zstd') return st.size;
    const declared = await zstdContentSize(f.path);
    if (declared !== null) return declared;
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = this.#decodedLength.get(f.path);
    if (hit?.key === key) return hit.len;
    const len = await zstdValidate(f.path);
    this.#decodedLength.set(f.path, { key, len });
    return len;
  }

  async #ingest(file: DiscoveredFile): Promise<FileTaskResult> {
    const q = await this.#quarantined(file);
    if (q) return q;
    if (file.agent === 'codex') {
      if ((await this.#supersedeCopies(file)) === 'held') {
        this.#held.add(file.path);
        return { outcome: 'unchanged', batches: 0, lines: 0 };
      }
      const st = await statFile(file.path);
      if (st) this.#mtimes.set(file.path, st.mtimeMs);
    }
    const r = await ingestFile(
      {
        repo: this.#opts.repo,
        adapters: this.#adapters,
        cache: this.#cache,
        retried: this.#retried,
        statusFor: this.#statusFor,
        ...(this.#opts.limits ? { limits: this.#opts.limits } : {}),
        ...(this.#opts.onChanges ? { onChanges: this.#opts.onChanges } : {}),
      },
      file,
    );
    if (r.error && r.outcome === 'error') {
      this.#failed.add(file.path);
      this.#opts.onError?.(`${file.path}: ${r.error}`, file.path);
    } else if (r.outcome !== 'error' && this.#failed.has(file.path)) {
      // Cleared only once the file is readable: an unchanged result for a file still marked
      // `error` (e.g. a corrupt `.zst` that is the only copy left) keeps the error.
      const readable =
        r.outcome !== 'unchanged' ||
        (await this.#opts.repo.getFileCheckpoint(file.path))?.status !== 'error';
      if (readable) {
        this.#failed.delete(file.path);
        this.#opts.onErrorCleared?.(file.path);
      }
    }
    // A written batch carried the current status; unchanged files are reconciled afterwards.
    if (r.sessionId && (r.outcome === 'ingested' || r.outcome === 'rebuilt')) {
      this.#status.set(r.sessionId, this.#statusFor(file));
    }
    return r;
  }

  /** Liveness of sessions whose files did not change (e.g. the CLI exited). */
  async #syncStatuses(files: DiscoveredFile[]): Promise<void> {
    const groups = new Map<SessionStatus, SessionId[]>();
    for (const f of files) {
      let id: SessionId;
      try {
        id = sessionIdForFile(f);
      } catch {
        continue;
      }
      const s = this.#statusFor(f);
      if (this.#status.get(id) === s) continue;
      this.#status.set(id, s);
      const list = groups.get(s) ?? [];
      list.push(id);
      groups.set(s, list);
    }
    for (const [status, ids] of groups) {
      const cs = await this.#opts.repo.setSessionStatus(ids, status);
      if (cs.changes.length > 0) this.#opts.onChanges?.(cs);
    }
  }

  /** One full pass: discover, ingest changed files (most recent first), mark vanished ones. */
  scanOnce(): Promise<ScanReport> {
    // A scan that has not started yet already covers this request (poll ticks pile up otherwise).
    if (this.#queuedScan) return this.#queuedScan;
    const p = this.#enqueue(async () => {
      this.#queuedScan = null;
      await this.#refreshLive();
      this.#codexFiles = null;
      this.#validated = new Map();
      this.#held = new Set();
      const files = await this.#discover();
      const withTime = await Promise.all(
        files.map(async (f) => ({ f, mtime: (await statFile(f.path))?.mtimeMs ?? 0 })),
      );
      withTime.sort((a, b) => b.mtime - a.mtime);
      const results: FileTaskResult[] = [];
      const total = withTime.length;
      let done = 0;
      for (const { f, mtime } of withTime) {
        if (this.#stopped) break;
        if (f.agent === 'codex') this.#mtimes.set(f.path, mtime);
        this.#known.set(f.path, f);
        this.#opts.onProgress?.({
          phase: 'scan',
          filesDone: done,
          filesTotal: total,
          current: f.path,
        });
        results.push(await this.#ingest(f));
        done++;
      }
      // No file is current any more: a crash in the phases below must not quarantine the last
      // file read (the ingest host quarantines `current`).
      this.#opts.onProgress?.({ phase: 'scan', filesDone: done, filesTotal: total });
      await this.#markVanished(new Set(files.map((f) => f.path)));
      // At startup only (the first scan of this process); `rebuild` covers explicit requests.
      const archiveRebuilt = this.#archiveChecked ? 0 : await this.#rebuildStaleMissing();
      // A held shorter copy does not speak for the session's liveness (it stays source_missing).
      await this.#syncStatuses(files.filter((f) => !this.#held.has(f.path)));
      this.#opts.onProgress?.({ phase: 'idle', filesDone: done, filesTotal: total });
      return { files: total, results, archiveRebuilt };
    });
    this.#queuedScan = p;
    return p;
  }

  async #markVanished(present: Set<string>): Promise<void> {
    const roots = [...this.#opts.roots.claudeCode, ...this.#opts.roots.codex];
    const files = await this.#opts.repo.listFiles({ status: ['active', 'idle', 'error'] });
    for (const f of files) {
      if (present.has(f.path) || !roots.some((r) => f.path.startsWith(r))) continue;
      if (await statFile(f.path)) continue;
      await this.#opts.repo.markFileMissing(f.fileId);
      this.#known.delete(f.path);
      this.#cache.delete(f.path);
    }
  }

  /** Re-ingests the given paths (fs.watch events); new session files trigger a full scan. */
  ingestPaths(paths: string[]): Promise<void> {
    const relevant = [...new Set(paths)].filter((p) =>
      /\.jsonl$|\.jsonl\.zst$|\.meta\.json$/.test(p),
    );
    const unknown = relevant.some((p) => !this.#known.has(p));
    if (unknown) return this.scanOnce().then(() => undefined);
    return this.#enqueue(async () => {
      for (const p of relevant) {
        const f = this.#known.get(p);
        if (f && !this.#stopped) await this.#ingest(f);
      }
    });
  }

  #deps() {
    return {
      repo: this.#opts.repo,
      adapters: this.#adapters,
      cache: this.#cache,
      retried: this.#retried,
      statusFor: this.#statusFor,
      ...(this.#opts.limits ? { limits: this.#opts.limits } : {}),
      ...(this.#opts.onChanges ? { onChanges: this.#opts.onChanges } : {}),
    };
  }

  /**
   * Sessions with a missing source file parsed by an older adapter are re-imported from the raw
   * archive when it covers the files (design.md §5.4 step 6); others stay as they are.
   */
  async #rebuildStaleMissing(): Promise<number> {
    this.#archiveChecked = true;
    const stale = new Map<SessionId, number>();
    for (const a of this.#adapters) {
      for (const cp of await this.#opts.repo.listFiles({
        agent: a.agent,
        status: ['missing'],
        adapterVersionBelow: a.version,
      })) {
        const f = classifyClaudePath(cp.rootPath, cp.path);
        try {
          if (f) stale.set(sessionIdForFile(f), a.version);
        } catch {
          // not a session file
        }
      }
    }
    let rebuilt = 0;
    for (const [id, version] of stale) {
      if (this.#stopped) break;
      const key = `${id}@${version}`;
      if (this.#archiveFailed.has(key)) continue;
      try {
        await rebuildFromArchive(this.#deps(), id);
        rebuilt++;
      } catch (e) {
        // Not retried by this process (an archive with a gap stays one).
        this.#archiveFailed.add(key);
        this.#opts.onError?.(e instanceof SourceMissingError ? e.message : `${id}: ${String(e)}`);
      }
    }
    return rebuilt;
  }

  /**
   * Drops a session's derived data and re-imports its files (from the raw archive when a source
   * file is missing; `SourceMissingError` when the archive does not cover it).
   */
  rebuild(sessionId: SessionId): Promise<void> {
    return this.#enqueue(async () => {
      try {
        await this.#opts.repo.rebuildSession(sessionId);
      } catch (e) {
        if (!(e instanceof SourceMissingError)) throw e;
        await rebuildFromArchive(this.#deps(), sessionId);
        return;
      }
      for (const [path, f] of this.#known) {
        try {
          if (sessionIdForFile(f) === sessionId) {
            this.#cache.delete(path);
            await this.#ingest(f);
          }
        } catch {
          // not a session file
        }
      }
    });
  }

  /** Initial scan, then follow changes until `stop()`. */
  async start(): Promise<void> {
    this.#stopped = false;
    await this.scanOnce();
    if (this.#stopped) return;
    const w = new SourceWatcher({
      roots: [...this.#opts.roots.claudeCode, ...this.#opts.roots.codex],
      ...(this.#opts.pollIntervalMs !== undefined
        ? { pollIntervalMs: this.#opts.pollIntervalMs }
        : {}),
    });
    w.on('change', (paths) => {
      this.ingestPaths(paths).catch((e) => this.#opts.onError?.(String(e)));
    });
    w.on('poll', () => {
      this.scanOnce().catch((e) => this.#opts.onError?.(String(e)));
    });
    w.on('error', (e) => this.#opts.onError?.(e.message));
    w.start();
    this.#watcher = w;
    // Search backfill and the retention schedule, after the first scan made sessions visible.
    this.#maintenance.start();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#watcher?.stop();
    this.#watcher = undefined;
    await this.#maintenance.stop();
    await this.#queue;
  }
}
