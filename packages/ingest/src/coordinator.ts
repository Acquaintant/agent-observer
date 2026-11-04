/**
 * Ingest coordinator (architecture.md §3.6, §5): discovers source files, feeds changed ones to
 * the file task, follows changes (fs.watch + poll) and keeps session liveness up to date. Runs in
 * the ingest worker, which owns the only write connection; it also runs in-thread for tests and
 * `agent-observer ingest --once`.
 */
import type { Adapter, DiscoveredFile, SessionId, SessionStatus } from '@agent-observer/model';
import {
  classifyClaudePath,
  discoverClaude,
  discoverCodex,
  liveClaudeSessions,
  SourceWatcher,
  statFile,
} from '@agent-observer/source';
import { type ChangeSet, type IngestRepository, SourceMissingError } from '@agent-observer/storage';
import type { BatchLimits } from './batcher';
import {
  DEFAULT_ADAPTERS,
  type FileState,
  type FileTaskResult,
  ingestFile,
  rebuildFromArchive,
  sessionIdForFile,
} from './file-task';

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
  onError?: (message: string) => void;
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
  /** Errored files already retried by this process (each is retried once at start). */
  readonly #retried = new Set<string>();
  readonly #known = new Map<string, DiscoveredFile>();
  readonly #status = new Map<SessionId, SessionStatus>();
  #live = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  #watcher: SourceWatcher | undefined;
  #stopped = false;
  #queuedScan: Promise<ScanReport> | null = null;
  /** The startup check for outdated sessions with missing sources ran (`#rebuildStaleMissing`). */
  #archiveChecked = false;
  /** `<session>@<adapter version>` archive rebuilds that failed in this process. */
  readonly #archiveFailed = new Set<string>();

  constructor(opts: CoordinatorOptions) {
    this.#opts = opts;
    this.#adapters = opts.adapters ?? DEFAULT_ADAPTERS;
  }

  /** Serialises work: the coordinator is the single writer. */
  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(fn, fn);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  #statusFor = (file: DiscoveredFile): SessionStatus => {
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

  async #discover(): Promise<DiscoveredFile[]> {
    const out: DiscoveredFile[] = [];
    for (const r of this.#opts.roots.claudeCode) out.push(...(await discoverClaude(r)));
    for (const r of this.#opts.roots.codex) out.push(...(await discoverCodex(r)));
    return out.filter((f) => this.#adapters.some((a) => a.matches(f)));
  }

  async #ingest(file: DiscoveredFile): Promise<FileTaskResult> {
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
    if (r.error && r.outcome === 'error') this.#opts.onError?.(`${file.path}: ${r.error}`);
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
      const files = await this.#discover();
      const withTime = await Promise.all(
        files.map(async (f) => ({ f, mtime: (await statFile(f.path))?.mtimeMs ?? 0 })),
      );
      withTime.sort((a, b) => b.mtime - a.mtime);
      const results: FileTaskResult[] = [];
      const total = withTime.length;
      let done = 0;
      for (const { f } of withTime) {
        if (this.#stopped) break;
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
      await this.#markVanished(new Set(files.map((f) => f.path)));
      // At startup only (the first scan of this process); `rebuild` covers explicit requests.
      const archiveRebuilt = this.#archiveChecked ? 0 : await this.#rebuildStaleMissing();
      await this.#syncStatuses(files);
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
    const relevant = [...new Set(paths)].filter((p) => /\.jsonl$|\.meta\.json$/.test(p));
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
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#watcher?.stop();
    this.#watcher = undefined;
    await this.#queue;
  }
}
