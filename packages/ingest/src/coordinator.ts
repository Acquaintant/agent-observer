/**
 * Ingest coordinator (architecture.md §3.6, §5): discovers source files, feeds changed ones to
 * the file task, follows changes (fs.watch + poll) and keeps session liveness up to date. Runs in
 * the ingest worker, which owns the only write connection; it also runs in-thread for tests and
 * `agent-observer ingest --once`.
 */
import { basename } from 'node:path';
import type {
  Adapter,
  AgentKind,
  DiscoveredFile,
  ImportFileResult,
  ImportReport,
  ScanSummary,
  SessionId,
  SessionStatus,
} from '@agent-observer/model';
import {
  classifyClaudePath,
  classifyCodexPath,
  codexLive,
  collectImportFiles,
  discoverClaude,
  discoverCodex,
  type FileStat,
  liveClaudeSessions,
  openOf,
  pickCodexPrimaries,
  readSubagentMeta,
  SourceWatcher,
  SUB_RE,
  sniffSessionFile,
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
  type RawBodyExpiry,
  REPLACED_PATH_PREFIX,
  type RetentionPolicy,
  SourceMissingError,
} from '@agent-observer/storage';
import type { BatchLimits } from './batcher';
import {
  DEFAULT_ADAPTERS,
  type FileState,
  type FileTaskResult,
  fileOfCheckpoint,
  flushVanished,
  IMPORT_CHANGED_ERROR,
  ingestFile,
  rebuildFromArchive,
  registrationOf,
  sessionIdForFile,
  WORKER_CRASH_ERROR,
} from './file-task';
import { ingestRawBodies, type RawBodiesConfig, type RawBodyScan } from './raw-bodies';
import { BACKFILL_SLICE, Maintenance, type RetentionSchedule } from './retention';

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
  /**
   * Raw-bodies directories of Claude Code (design.md §4.4): read at the end of every scan, and
   * when their `index.jsonl` changes while following.
   */
  rawBodies?: readonly RawBodiesConfig[];
  /** Something worth a log line that is not an error (e.g. raw bodies past their age dropped). */
  onNotice?: (message: string) => void;
}

export interface ScanReport {
  files: number;
  results: FileTaskResult[];
  /** Sessions re-imported from the raw archive by this scan (the startup check, §5.4.6). */
  archiveRebuilt: number;
  /** `<path>: <message>` of every file whose ingest failed in this scan. */
  errors: string[];
  /**
   * Files this scan looked at again without a new byte, for the final flush their session's
   * end called for (design.md §5.4 step 3): a session that timed out, or files the one-off
   * repair of an older store reopened. Counted in every scan (also the one that goes on after
   * an interrupted repair); absent when there were none.
   */
  reopened?: number;
  /** What the raw-bodies directories gave (absent when none is configured or active). */
  rawBodies?: RawBodyScan;
  /** Raw bodies whose content this scan dropped for their age (absent when none). */
  rawBodiesExpired?: RawBodyExpiry;
}

export function summarizeScan(r: ScanReport): ScanSummary {
  const outcomes: ScanSummary['outcomes'] = {};
  for (const x of r.results) outcomes[x.outcome] = (outcomes[x.outcome] ?? 0) + 1;
  // Sessions whose missing sources were re-imported from the raw archive (design.md §5.4.6).
  if (r.archiveRebuilt > 0) outcomes.rebuilt = (outcomes.rebuilt ?? 0) + r.archiveRebuilt;
  const sessions = new Set(r.results.map((x) => x.sessionId).filter(Boolean)).size;
  return { files: r.files, outcomes, sessions, errors: r.errors };
}

/** A Claude file that an import brought in (or names), with its registration when it has one. */
interface ClaudeCopy {
  f: DiscoveredFile;
  cp: FileCheckpoint | null;
  /** Registered and ingested, but the path no longer holds it (it only marks the session). */
  gone?: boolean;
}

/** An imported path is its own real path, or it is not opened (source/open.ts). */
const EXACT = { exact: true } as const;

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
  /** Registered files by agent and `native_session_id`, loaded lazily once per scan. */
  #copies = new Map<AgentKind, Map<string, FileCheckpoint[]>>();
  /**
   * Claude files that stand for a session an imported file also claims (last discovery): like a
   * Codex primary, such a file may take the checkpoint over from another copy.
   */
  #shared = new Set<string>();
  /** Files whose last ingest reported an error to `onError`. */
  readonly #failed = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  #watcher: SourceWatcher | undefined;
  #stopped = false;
  #queuedScan: Promise<ScanReport> | null = null;
  /** The startup check for outdated sessions with missing sources ran (`#rebuildStaleMissing`). */
  #archiveChecked = false;
  #repairAsked = false;
  /** The first scan of this process says in the log what it caught up on. */
  #firstScan = true;
  /**
   * Files that do not speak for their session's liveness this scan: a copy shorter than what
   * was imported (held), a path that no longer holds the file (gone, or refused).
   */
  #held = new Set<string>();
  /** Decoded lengths of `.zst` copies without a content size (see `#lengthOf`). */
  readonly #decodedLength = new Map<string, { key: string; len: number }>();
  /** `<session>@<adapter version>` archive rebuilds that failed in this process. */
  readonly #archiveFailed = new Set<string>();
  /**
   * Files the last discovery left out because another file stands for their session (a Codex
   * copy, or a Claude transcript also brought in by an import): path → that other file's path.
   */
  #represented = new Map<string, string>();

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
    // Before the first piece of work of this process (a scan, an import, a rebuild): the
    // one-off repair of an older store. On a new store it only leaves its mark, so nothing
    // this version writes is ever taken for something an earlier version left.
    const work = async () => {
      await this.#repairOnce();
      return fn();
    };
    const p = this.#queue.then(work, work);
    this.#queue = p.catch(() => undefined);
    return p;
  }

  #statusFor = (file: DiscoveredFile): SessionStatus => {
    // An imported file is a one-off copy: nothing says its session is still running.
    if (file.imported) return 'ended';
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
  async #discover(
    extra: readonly DiscoveredFile[] = [],
    resolved: ReadonlyMap<string, DiscoveredFile> = new Map(),
  ): Promise<DiscoveredFile[]> {
    let out: DiscoveredFile[] = [];
    for (const r of this.#opts.roots.claudeCode) out.push(...(await discoverClaude(r)));
    const codex: DiscoveredFile[] = [];
    for (const r of this.#opts.roots.codex) codex.push(...(await discoverCodex(r)));
    this.#represented = new Map();
    // Imported files (design.md §5.4 step 8) are not under a root: the store remembers the
    // ones that were ingested, and each scan takes those whose path still holds that file
    // (the others: `#markVanished`). An import adds `extra` (files it names that are not
    // registered) and `resolved` (registered ones it has already looked at).
    const seen = new Set([...out, ...codex].map((f) => f.path));
    const claude: ClaudeCopy[] = [];
    const add = (f: DiscoveredFile, cp: FileCheckpoint | null) => {
      seen.add(f.path);
      if (f.agent === 'codex') codex.push(f);
      else claude.push({ f, cp });
    };
    for (const cp of await this.#opts.repo.listFiles({ imported: true })) {
      if (seen.has(cp.path) || cp.path.startsWith(REPLACED_PATH_PREFIX)) continue;
      const known = fileOfCheckpoint(cp);
      const st = known ? await statFile(cp.path, EXACT) : null;
      if (known && !st && known.agent !== 'codex' && cp.committedOffset > 0) {
        // Gone, but its rows are there: a copy of the session under a root must take the
        // checkpoint over (or be held), not be read into the session as a second file.
        if (cp.status !== 'superseded') claude.push({ f: known, cp, gone: true });
        continue;
      }
      if (!known || !st) continue;
      const named = resolved.get(cp.path);
      if (named) {
        add(named, cp);
        continue;
      }
      const now = await this.#reidentify(cp, known, st);
      if ('file' in now) add(now.file, now.cp);
    }
    for (const f of extra) if (!seen.has(f.path)) add(f, null);
    this.#shared = new Set();
    if (claude.length > 0) out = await this.#claudeOwners(out, claude);
    let dupes = 0;
    for (const g of await pickCodexPrimaries(codex)) {
      const chosen = await this.#chooseCodex(g.candidates);
      out.push(chosen);
      for (const c of g.candidates) if (c !== chosen) this.#represented.set(c.path, chosen.path);
      dupes += g.others.length;
    }
    this.#codexDuplicates = dupes;
    return out.filter((f) => this.#adapters.some((a) => a.matches(f)));
  }

  /**
   * What an imported path holds now (design.md §5.4 step 8). Nothing follows an imported file,
   * so when its stat changed the path may hold something else: the first records are read
   * again. Same session: the file as registered (the file task then appends, or refuses a
   * rewrite). Another session: the old registration gives up the path (`markFileReplaced`: its
   * session reads `source_missing`, rows and archive kept) and the content is a new file of its
   * own. Not a session file: the registration reads as missing and nothing is read.
   * `explicit` (an import names the path): looked at even when the stat is unchanged.
   */
  async #reidentify(
    cp: FileCheckpoint,
    known: DiscoveredFile,
    st: FileStat,
    explicit?: { agent?: AgentKind | undefined },
  ): Promise<{ file: DiscoveredFile; cp: FileCheckpoint | null } | { reason: string }> {
    const repo = this.#opts.repo;
    const refused = cp.status === 'missing' && cp.lastError === IMPORT_CHANGED_ERROR;
    if (!explicit && statUnchanged(cp, st)) {
      // The bytes ingested — or the bytes already refused, which are still not the file.
      return refused
        ? { reason: IMPORT_CHANGED_ERROR }
        : { file: await withSubagentMeta(known), cp };
    }
    let s = await sniffSessionFile(cp.path, explicit?.agent);
    // A file that needed `--agent` when it was imported is recognised the same way again.
    if ('reason' in s && !explicit?.agent) s = await sniffSessionFile(cp.path, cp.agent);
    if ('reason' in s) {
      if (!refused || !statUnchanged(cp, st)) {
        if (cp.status !== 'missing') await repo.markFileMissing(cp.fileId);
        this.#forgetStatus(cp);
        await repo.commitBatch(
          emptyBatch({
            fileId: cp.fileId,
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            lastError: IMPORT_CHANGED_ERROR,
          }),
        );
        this.#cache.delete(cp.path);
        this.#known.delete(cp.path);
      }
      return { reason: s.reason };
    }
    const f = s.file;
    if (
      f.agent === known.agent &&
      f.role === known.role &&
      f.nativeSessionId === known.nativeSessionId &&
      f.subagentId === known.subagentId
    )
      return { file: f, cp };
    await repo.markFileReplaced(cp.fileId);
    this.#forgetStatus(cp);
    this.#cache.delete(cp.path);
    this.#known.delete(cp.path);
    this.#copies.delete(cp.agent);
    return { file: f, cp: null };
  }

  /**
   * One file per Claude session that an imported file claims (design.md §5.4 step 8), by the
   * rule Codex copies follow: the longest copy stands for the session; of equally long copies
   * the one under a root, then the one already ingested, then the earliest import. The other
   * copies are left out (`#represented`) — also a shorter copy under a root. `#shared` names
   * every file chosen here, so `#ingest` lets it take the checkpoint over from the copy that
   * was ingested before (`#supersedeCopies`, which holds a remaining copy that is shorter than
   * what was imported). Sessions no import is involved in are not touched.
   */
  async #claudeOwners(
    rootFiles: DiscoveredFile[],
    imported: readonly ClaudeCopy[],
  ): Promise<DiscoveredFile[]> {
    const key = (f: DiscoveredFile): string | null => {
      try {
        return sessionIdForFile(f);
      } catch {
        return null;
      }
    };
    const groups = new Map<string, ClaudeCopy[]>();
    for (const x of imported) {
      const k = key(x.f);
      if (!k) continue;
      const g = groups.get(k) ?? [];
      g.push(x);
      groups.set(k, g);
    }
    const taken = new Set<string>();
    for (const f of rootFiles) {
      const k = key(f);
      const g = k ? groups.get(k) : undefined;
      if (!g || !k || taken.has(k)) continue;
      taken.add(k);
      g.push({ f, cp: await this.#opts.repo.getFileCheckpoint(f.path) });
    }
    const add: DiscoveredFile[] = [];
    const drop = new Set<string>();
    for (const all of groups.values()) {
      const g = all.filter((x) => !x.gone);
      if (g.length === 0) continue; // every copy is gone: `#markVanished`
      const ranked = await Promise.all(
        g.map(async (x) => ({
          ...x,
          len: await this.#lengthOf(x.f).catch(() => -1),
          ingested: x.cp !== null && x.cp.committedOffset > 0 && x.cp.status !== 'superseded',
        })),
      );
      ranked.sort(
        (a, b) =>
          b.len - a.len ||
          Number(a.f.imported === true) - Number(b.f.imported === true) ||
          Number(b.ingested) - Number(a.ingested) ||
          (a.cp?.fileId ?? Number.MAX_SAFE_INTEGER) - (b.cp?.fileId ?? Number.MAX_SAFE_INTEGER),
      );
      const winner = (ranked[0] as (typeof ranked)[number]).f;
      this.#shared.add(winner.path);
      if (winner.imported) add.push(winner);
      for (const x of ranked.slice(1)) {
        this.#represented.set(x.f.path, winner.path);
        if (!x.f.imported) drop.add(x.f.path);
      }
    }
    return [...rootFiles.filter((f) => !drop.has(f.path)), ...add];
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
    const st = await statFile(f.path, openOf(f));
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
      await zstdValidate(f.path, openOf(f));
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
    const st = await statFile(file.path, openOf(file));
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
   * The same holds for a Claude session an imported file claims (`#shared`): the copy under a
   * root, or the next import, takes over from the imported copy that was ingested.
   */
  async #supersedeCopies(primary: DiscoveredFile): Promise<'held' | undefined> {
    const repo = this.#opts.repo;
    const cur = await repo.getFileCheckpoint(primary.path);
    if (cur && cur.status !== 'superseded' && cur.committedOffset > 0) return;
    // Every other registered copy of the thread: still on disk next to the primary, or moved
    // away (renamed into archived_sessions, or the `.jsonl` deleted after compression).
    let copies = this.#copies.get(primary.agent);
    if (!copies) {
      copies = new Map();
      for (const cp of await repo.listFiles({ agent: primary.agent })) {
        if (!cp.nativeSessionId) continue;
        const list = copies.get(cp.nativeSessionId) ?? [];
        list.push(cp);
        copies.set(cp.nativeSessionId, list);
      }
      this.#copies.set(primary.agent, copies);
    }
    // `native_session_id` as registered: the thread id, or `<session>/agent-<id>` (Claude).
    const native = registrationOf(primary).nativeSessionId ?? '';
    const ingested = (copies.get(native) ?? []).filter(
      (cp) => cp.path !== primary.path && cp.status !== 'superseded' && cp.committedOffset > 0,
    );
    if (ingested.length === 0) return;
    // The ingested copy is gone and what is left is shorter than what was already imported
    // (e.g. an older copy in archived_sessions): keep the derived rows instead of rebuilding
    // from less. The gone file is then marked missing (the session reads `source_missing`);
    // when a copy at least as long reappears it takes over as usual (design.md §5.4 step 5).
    const best = ingested.reduce((a, b) => (b.committedOffset > a.committedOffset ? b : a));
    if (!(await statFile(best.path, { exact: best.imported }))) {
      // Checked before decoding for validity: a held copy is not read again while its stat
      // stays the same (a corrupt one is left to the usual check below).
      const len = await this.#lengthOf(primary).catch(() => null);
      if (len !== null && len < best.committedOffset) return 'held';
    }
    // Never move the checkpoint onto a copy that does not decode.
    if (primary.codec === 'zstd' && !(await this.#zstdUsable(primary))) return;
    this.#copies.delete(primary.agent);
    const target = cur ?? (await repo.ensureFile(registrationOf(primary)));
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
    const st = await statFile(f.path, openOf(f));
    if (!st) return 0;
    if (f.codec !== 'zstd') return st.size;
    const declared = await zstdContentSize(f.path, openOf(f));
    if (declared !== null) return declared;
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = this.#decodedLength.get(f.path);
    if (hit?.key === key) return hit.len;
    const len = await zstdValidate(f.path, openOf(f));
    this.#decodedLength.set(f.path, { key, len });
    return len;
  }

  async #ingest(
    file: DiscoveredFile,
    opts: { allowImportedRewrite?: boolean } = {},
  ): Promise<FileTaskResult> {
    const q = await this.#quarantined(file);
    if (q) return q;
    if (file.agent === 'codex' || this.#shared.has(file.path)) {
      if ((await this.#supersedeCopies(file)) === 'held') {
        this.#held.add(file.path);
        return { outcome: 'unchanged', batches: 0, lines: 0 };
      }
    }
    if (file.agent === 'codex') {
      const st = await statFile(file.path, openOf(file));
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
        ...(opts.allowImportedRewrite ? { allowImportedRewrite: true } : {}),
      },
      file,
    );
    if (r.outcome === 'missing') {
      // The file is not there (or not the file it was): it does not speak for its session's
      // liveness, and the status the store now holds (`source_missing`) is not the cached one.
      this.#held.add(file.path);
      if (r.sessionId) this.#status.delete(r.sessionId);
    }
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

  /** The store changed the status of `cp`'s session behind the cache (it was marked missing). */
  #forgetStatus(cp: FileCheckpoint): void {
    const f = fileOfCheckpoint(cp);
    try {
      if (f) this.#status.delete(sessionIdForFile(f));
    } catch {
      // not a session file
    }
  }

  /** Reads what is new in the raw-bodies directories; never throws. */
  async #scanRawBodies(): Promise<RawBodyScan | undefined> {
    let total: RawBodyScan | undefined;
    for (const cfg of this.#opts.rawBodies ?? []) {
      try {
        const r = await ingestRawBodies(
          { repo: this.#opts.repo, onError: (m) => this.#opts.onError?.(m) },
          cfg,
        );
        if (!r.active) continue;
        total ??= {
          active: true,
          lines: 0,
          badLines: 0,
          stored: 0,
          linked: 0,
          pending: 0,
          missing: 0,
          expired: 0,
          final: 0,
        };
        for (const k of [
          'lines',
          'badLines',
          'stored',
          'linked',
          'pending',
          'missing',
          'expired',
          'final',
        ] as const)
          total[k] += r[k];
      } catch (e) {
        this.#opts.onError?.(
          `raw bodies ${cfg.dir}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    return total;
  }

  /**
   * Stored raw bodies past `retention.rawBodies.maxAgeDays` lose their content (design.md
   * §5.6). At the end of every scan, whatever `retention.auto` says: it only drops raw-body
   * content, never session data, and the usual answer (nothing is past its age) is one index
   * lookup. Never throws.
   */
  async #expireRawBodies(): Promise<RawBodyExpiry | undefined> {
    const days = (this.#opts.rawBodies ?? [])
      .map((c) => c.maxAgeDays)
      .filter((d): d is number => d !== undefined && d > 0);
    if (days.length === 0) return undefined;
    const maxAgeDays = Math.min(...days);
    try {
      const r = await this.#opts.repo.expireRawBodies({ maxAgeDays });
      if (r.expired === 0) return undefined;
      this.#opts.onNotice?.(
        `raw bodies: dropped the stored content of ${r.expired} call(s) older than ${maxAgeDays} day(s) (${r.blobsRemoved} blob(s) freed); the files in the directory are not touched`,
      );
      return r;
    } catch (e) {
      this.#opts.onError?.(`raw bodies expiry: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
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

  /**
   * Stores written before a non-final flush was recorded (design.md §5.4 step 3): once per
   * store, the files that stopped inside a turn are flushed as final by the scan that follows
   * (`reopenUnfinalized`). Retried before later work until the transaction succeeds.
   */
  async #repairOnce(): Promise<void> {
    if (this.#repairAsked) return;
    try {
      const agents = this.#adapters.filter((a) => a.holdsBack).map((a) => a.agent);
      await this.#opts.repo.reopenUnfinalized([...new Set(agents)]);
      this.#repairAsked = true;
    } catch (e) {
      this.#opts.onError?.(`final-flush repair: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** One full pass: discover, ingest changed files (most recent first), mark vanished ones. */
  scanOnce(): Promise<ScanReport> {
    // A scan that has not started yet already covers this request (poll ticks pile up otherwise).
    if (this.#queuedScan) return this.#queuedScan;
    const p = this.#enqueue(async () => {
      this.#queuedScan = null;
      await this.#refreshLive();
      this.#copies = new Map();
      this.#validated = new Map();
      this.#held = new Set();
      const files = await this.#discover();
      const withTime = await Promise.all(
        files.map(async (f) => {
          const st = await statFile(f.path, openOf(f));
          if (!st) this.#held.add(f.path);
          return { f, mtime: st?.mtimeMs ?? 0 };
        }),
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
      const errors: string[] = [];
      withTime.forEach(({ f }, i) => {
        const r = results[i];
        if (r?.outcome === 'error' && r.error) errors.push(`${f.path}: ${r.error}`);
      });
      // No file is current any more: a crash in the phases below must not quarantine the last
      // file read (the ingest host quarantines `current`).
      this.#opts.onProgress?.({ phase: 'scan', filesDone: done, filesTotal: total });
      await this.#markVanished(new Set(files.map((f) => f.path)), results, errors);
      // At startup only (the first scan of this process); `rebuild` covers explicit requests.
      const archiveRebuilt = this.#archiveChecked ? 0 : await this.#rebuildStaleMissing();
      // A held shorter copy does not speak for the session's liveness (it stays source_missing).
      await this.#syncStatuses(files.filter((f) => !this.#held.has(f.path)));
      // After the transcripts, so most bodies find their step at once (either order works).
      const rawBodies = await this.#scanRawBodies();
      const rawBodiesExpired = await this.#expireRawBodies();
      this.#opts.onProgress?.({ phase: 'idle', filesDone: done, filesTotal: total });
      const reopened = results.filter((r) => r.finalFlush).length;
      // Said once per process, for what its first scan caught up on: sessions that ended
      // while no server ran, and the files a repair (also one that was interrupted) reopened.
      if (this.#firstScan && reopened > 0) {
        const wrote = results.filter((r) => r.finalFlush && r.outcome === 'ingested').length;
        this.#opts.onNotice?.(
          `${reopened} session file(s) whose session had ended without a final flush were read once more; ${wrote} had something left to write`,
        );
      }
      this.#firstScan = false;
      return {
        files: total,
        results,
        archiveRebuilt,
        errors,
        ...(reopened > 0 ? { reopened } : {}),
        ...(rawBodies ? { rawBodies } : {}),
        ...(rawBodiesExpired ? { rawBodiesExpired } : {}),
      };
    });
    this.#queuedScan = p;
    return p;
  }

  async #markVanished(
    present: Set<string>,
    results: FileTaskResult[],
    errors: string[],
  ): Promise<void> {
    const roots = [...this.#opts.roots.claudeCode, ...this.#opts.roots.codex];
    const files = await this.#opts.repo.listFiles({ status: ['active', 'idle', 'error'] });
    for (const f of files) {
      if (present.has(f.path)) continue;
      // A file outside the configured roots is left alone (its source may just be disabled),
      // unless it was imported: then only its own path says whether it still exists.
      if (!f.imported && !roots.some((r) => f.path.startsWith(r))) continue;
      // Not there as the file it was (gone, or no longer a regular file at its own path).
      if (await statFile(f.path, { exact: f.imported })) continue;
      // What its parser was still holding back (the session was live) is written first.
      const state = this.#cache.get(f.path);
      const file = state ? fileOfCheckpoint(f) : null;
      if (state && file) {
        try {
          await flushVanished(this.#deps(), f, state, sessionIdForFile(file));
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          const message = `${f.path}: ${error}`;
          errors.push(message);
          results.push({
            outcome: 'error',
            fileId: f.fileId,
            sessionId: sessionIdForFile(file),
            batches: 0,
            lines: 0,
            error,
          });
          this.#opts.onError?.(message, f.path);
          this.#failed.add(f.path);
          continue;
        }
      }
      await this.#opts.repo.markFileMissing(f.fileId);
      if (this.#failed.delete(f.path)) this.#opts.onErrorCleared?.(f.path);
      this.#forgetStatus(f);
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
        // A registration nothing was ever read from has nothing to rebuild.
        if (cp.lastIngestAt === null) continue;
        const f = cp.agent === 'claude-code' ? fileOfCheckpoint(cp) : null;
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

  /**
   * Explicit import (design.md §5.4 step 8): the session files under `paths` (files, or
   * directories walked for `.jsonl` / `.jsonl.zst`) are recognised by their content, registered
   * under the agent's import source and ingested once through the normal pipeline. Later scans
   * keep them for as long as their path exists; nothing watches them. Copy identity is the
   * scan's: a file whose session another file already stands for is reported as `duplicate`.
   */
  importPaths(paths: readonly string[], agent?: AgentKind): Promise<ImportReport> {
    return this.#enqueue(async () => {
      const repo = this.#opts.repo;
      const { files: candidates, skipped } = await collectImportFiles(paths);
      const report: ImportFileResult[] = skipped.map((s) => ({
        path: s.path,
        status: 'skipped' as const,
        detail: s.reason,
      }));
      const wanted: DiscoveredFile[] = [];
      // Not registered until they are ingested: a copy of a session another file stands for
      // is reported as a duplicate and leaves nothing behind.
      const extra: DiscoveredFile[] = [];
      const resolved = new Map<string, DiscoveredFile>();
      for (const path of candidates) {
        const cp = await repo.getFileCheckpoint(path);
        // A root's file (registered, or found a little before the scan would): the scan's.
        let file = cp ? (cp.imported ? null : fileOfCheckpoint(cp)) : this.#underRoot(path);
        if (!file) {
          const known = cp ? fileOfCheckpoint(cp) : null;
          const st = cp && known ? await statFile(path, EXACT) : null;
          if (cp && known && st) {
            // Imported before: what the path holds now decides (it may be another session).
            const now = await this.#reidentify(cp, known, st, { agent });
            if ('reason' in now) {
              report.push({ path, status: 'skipped', detail: now.reason });
              continue;
            }
            file = now.file;
            if (now.cp) resolved.set(path, file);
            else extra.push(file);
          } else {
            const s = await sniffSessionFile(path, agent);
            if ('reason' in s) {
              report.push({ path, status: 'skipped', detail: s.reason });
              continue;
            }
            file = s.file;
            extra.push(file);
          }
        }
        if (!this.#adapters.some((a) => a.matches(file))) {
          report.push({ path, status: 'skipped', detail: 'no adapter reads this kind of file' });
          continue;
        }
        wanted.push(file);
      }
      // The same discovery as a scan decides which file stands for each session.
      await this.#refreshLive();
      this.#copies = new Map();
      this.#validated = new Map();
      this.#held = new Set();
      const byPath = new Map((await this.#discover(extra, resolved)).map((f) => [f.path, f]));
      const done = new Map<string, FileTaskResult>();
      let n = 0;
      for (const w of wanted) {
        const rep = this.#represented.get(w.path);
        const target = byPath.get(rep ?? w.path);
        const base = { path: w.path, agent: w.agent };
        if (!target) {
          report.push({ ...base, status: 'error', detail: 'disappeared during the import' });
          continue;
        }
        let r = done.get(target.path);
        if (!r && !this.#stopped) {
          this.#known.set(target.path, target);
          this.#opts.onProgress?.({
            phase: 'scan',
            filesDone: n,
            filesTotal: wanted.length,
            current: target.path,
          });
          // Named by the user: a rewritten imported file replaces its session.
          r = await this.#ingest(target, { allowImportedRewrite: target.path === w.path });
          done.set(target.path, r);
        }
        n++;
        const id = r?.sessionId;
        const withId = id ? { ...base, sessionId: id } : base;
        if (!r) report.push({ ...base, status: 'error', detail: 'stopped before it was read' });
        else if (r.outcome === 'error')
          report.push({ ...withId, status: 'error', detail: r.error ?? 'failed' });
        else if (rep !== undefined) report.push({ ...withId, status: 'duplicate', detail: rep });
        else if (r.outcome === 'ingested' || r.outcome === 'rebuilt')
          report.push({ ...withId, status: 'imported' });
        else if (r.outcome === 'unchanged') report.push({ ...withId, status: 'unchanged' });
        else report.push({ ...withId, status: 'skipped', detail: r.error ?? r.outcome });
      }
      // A file that was missing and is back unchanged wrote no batch: its session's status.
      const read = [...done.keys()].map((p) => byPath.get(p)).filter((f) => f !== undefined);
      await this.#syncStatuses(read.filter((f) => !this.#held.has(f.path)));
      this.#opts.onProgress?.({ phase: 'idle', filesDone: n, filesTotal: wanted.length });
      const count = (s: ImportFileResult['status']) => report.filter((x) => x.status === s).length;
      return {
        found: candidates.length,
        imported: count('imported'),
        unchanged: count('unchanged'),
        duplicates: count('duplicate'),
        skipped: count('skipped'),
        errors: count('error'),
        sessions: new Set(
          report
            .filter((x) => x.status === 'imported' || x.status === 'unchanged')
            .map((x) => x.sessionId)
            .filter(Boolean),
        ).size,
        files: report,
      };
    });
  }

  /** `path` as a session file of one of the configured roots, when it is one. */
  #underRoot(path: string): DiscoveredFile | null {
    for (const r of this.#opts.roots.claudeCode) {
      const f = classifyClaudePath(r, path);
      if (f && f.role !== 'subagent_meta') return f;
    }
    for (const r of this.#opts.roots.codex) {
      const f = classifyCodexPath(r, path);
      if (f) return f;
    }
    return null;
  }

  /**
   * Runs the search backfill and the remask to the end (design.md §5.3). `start()` does this in
   * the background; a one-shot scan or import (manual mode, `ingest --once`) waits for it.
   */
  settle(): Promise<void> {
    return this.#enqueue(async () => {
      while (!this.#stopped) {
        if ((await this.#opts.repo.backfillSearchIndex(BACKFILL_SLICE)).done) break;
      }
    });
  }

  /** Initial scan, then follow changes until `stop()`. */
  async start(): Promise<void> {
    this.#stopped = false;
    await this.scanOnce();
    if (this.#stopped) return;
    const bodyDirs = (this.#opts.rawBodies ?? []).map((c) => c.dir);
    const w = new SourceWatcher({
      roots: [...this.#opts.roots.claudeCode, ...this.#opts.roots.codex, ...bodyDirs],
      ...(this.#opts.pollIntervalMs !== undefined
        ? { pollIntervalMs: this.#opts.pollIntervalMs }
        : {}),
    });
    w.on('change', (paths) => {
      // A change in a raw-bodies directory is not a transcript: only that directory is read.
      const inBodies = (p: string) => bodyDirs.some((d) => p === d || p.startsWith(`${d}/`));
      const rest = paths.filter((p) => !inBodies(p));
      if (rest.length < paths.length) {
        this.#enqueue(() => this.#scanRawBodies()).catch((e) => this.#opts.onError?.(String(e)));
      }
      if (rest.length === 0) return;
      this.ingestPaths(rest).catch((e) => this.#opts.onError?.(String(e)));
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

/** An imported Claude subagent transcript that kept Claude's name has its `.meta.json` next to it. */
async function withSubagentMeta(f: DiscoveredFile): Promise<DiscoveredFile> {
  if (f.role !== 'subagent' || !SUB_RE.test(basename(f.path))) return f;
  const meta = await readSubagentMeta(f.path, openOf(f));
  return meta === undefined ? f : { ...f, meta };
}
