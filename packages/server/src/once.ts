/**
 * One-shot commands: `ingest --once`, `import`, `rebuild` and `prune` (architecture.md §3.9).
 */

import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  Coordinator,
  type FileTaskOutcome,
  type RawBodyRestore,
  type RawBodyScan,
  restoreRawBodies,
  summarizeScan,
} from '@agent-observer/ingest';
import {
  type AgentKind,
  type ApiError,
  type ImportReport,
  type IngestJobResponse,
  type IngestJobState,
  toSessionId,
} from '@agent-observer/model';
import {
  type MigrateOptions,
  type PruneReport,
  type RetentionPolicy,
  SourceMissingError,
} from '@agent-observer/storage';
import { accountSources, learnAccountValues } from './account-sources';
import { MUTATION_HEADER } from './app';
import { LISTEN_HOST, type ResolvedConfig, rawBodiesOf } from './config';
import { readServerToken, serverTokenPath } from './server-token';
import { openStorage } from './storage';
import { acquireWriterLock, WriterLockError } from './writer-lock';

export interface OnceReport {
  files: number;
  outcomes: Partial<Record<FileTaskOutcome, number>>;
  errors: string[];
  sessions: number;
  ms: number;
  /** Raw API bodies whose stored content this run dropped for their age (design.md §5.6). */
  rawBodiesExpired?: number;
  /** What the raw-bodies directory gave in this run (absent when it is not in use). */
  rawBodies?: RawBodyScan;
  /**
   * Session files this run looked at again without a new byte, for the final flush their
   * session's end called for (design.md §5.4 step 3); absent when there were none.
   */
  reopened?: number;
}

type OpenStorage = Awaited<ReturnType<typeof openStorage>>;

interface Session {
  storage: OpenStorage;
  errors: string[];
  /** A new coordinator (empty parser cache) with the account values set. */
  coordinator(): Coordinator;
}

async function withCoordinator<T>(
  config: ResolvedConfig,
  fn: (c: Coordinator, x: Session) => Promise<T>,
  migrate: MigrateOptions = {},
  beforeMigrate?: (storage: OpenStorage) => Promise<void>,
): Promise<T> {
  const lock = acquireWriterLock(config.dbPath);
  let storage: OpenStorage;
  try {
    storage = await openStorage(config);
  } catch (e) {
    lock.release();
    throw e;
  }
  try {
    await beforeMigrate?.(storage);
    await storage.migrate(migrate);
    const errors: string[] = [];
    // Search docs are masked with the account sources' values too (design.md §5.3; memory only).
    const { values } = await learnAccountValues(accountSources(config), (name) =>
      errors.push(`privacy: account source ${name} failed`),
    );
    const coordinator = () => {
      const c = new Coordinator({
        repo: storage.ingest,
        roots: { claudeCode: config.claudeRoots, codex: config.codexRoots },
        claudeSessionsDirs: config.claudeSessionsDirs,
        rawBodies: rawBodiesOf(config),
        onError: (m) => errors.push(m),
      });
      c.setPrivateValues(values);
      return c;
    };
    const r = await fn(coordinator(), { storage, errors, coordinator });
    // The serve worker's Maintenance is not running here: finish the search backfill and the
    // remask (docs written before the account values grew) before returning (design.md §5.3).
    for (;;) if ((await storage.ingest.backfillSearchIndex(500)).done) break;
    return r;
  } finally {
    await storage.close();
    lock.release();
  }
}

export function runIngestOnce(config: ResolvedConfig): Promise<OnceReport> {
  const t0 = Date.now();
  return withCoordinator(config, async (c, { errors }) => {
    const scan = await c.scanOnce();
    const s = summarizeScan(scan);
    return {
      files: s.files,
      outcomes: s.outcomes,
      errors,
      sessions: s.sessions,
      ms: Date.now() - t0,
      ...(scan.rawBodiesExpired ? { rawBodiesExpired: scan.rawBodiesExpired.expired } : {}),
      ...(scan.rawBodies ? { rawBodies: scan.rawBodies } : {}),
      ...(scan.reopened ? { reopened: scan.reopened } : {}),
    };
  });
}

export interface ImportRun {
  report: ImportReport;
  /** Who did it: this process, or the running server that holds the writer lock (its pid). */
  via: 'direct' | { serverPid: number; url: string };
  ms: number;
}

/**
 * `agent-observer import <path>...` (design.md §5.4 step 8). With the writer lock free, this
 * process imports the files itself. When a running `serve` holds the lock, the request is handed
 * to it (`POST /api/ingest/import` on the configured port) and its result is waited for; when
 * the lock's owner is not a server on that port, the lock error says who holds it.
 */
export async function runImport(
  config: ResolvedConfig,
  paths: readonly string[],
  opts: { agent?: AgentKind; pollMs?: number; timeoutMs?: number } = {},
): Promise<ImportRun> {
  const t0 = Date.now();
  try {
    const report = await withCoordinator(config, (c) => c.importPaths(paths, opts.agent));
    return { report, via: 'direct', ms: Date.now() - t0 };
  } catch (e) {
    if (!(e instanceof WriterLockError)) throw e;
    const r = await forwardImport(config, paths, e, opts);
    return { ...r, ms: Date.now() - t0 };
  }
}

async function forwardImport(
  config: ResolvedConfig,
  paths: readonly string[],
  lock: WriterLockError,
  opts: { agent?: AgentKind; pollMs?: number; timeoutMs?: number },
): Promise<Pick<ImportRun, 'report' | 'via'>> {
  const url = `http://${LISTEN_HOST}:${config.port}`;
  interface Status {
    pid?: number;
    job?: IngestJobState | null;
  }
  const status = async (): Promise<Status | null> => {
    try {
      const r = await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(5000) });
      return r.ok ? ((await r.json()) as Status) : null;
    } catch {
      return null;
    }
  };
  const s = await status();
  if (!s) throw new Error(`${lock.message}; no agent-observer server answers on ${url}`);
  // Only the lock's owner writes to this database: a server on that port with another pid
  // serves some other database (or is in manual mode while another command holds the lock).
  if (s.pid !== lock.pid)
    throw new Error(`${lock.message}; the server on ${url} is not that process`);
  // Import needs the server's token (design.md §6): readable only by the user who runs it.
  const token = readServerToken(config.dbPath);
  if (!token)
    throw new Error(
      `${lock.message}; cannot read that server's import token (${serverTokenPath(config.dbPath)})`,
    );
  const headers = {
    'content-type': 'application/json',
    [MUTATION_HEADER]: '1',
    authorization: `Bearer ${token}`,
  };
  const res = await fetch(`${url}/api/ingest/import`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ paths, ...(opts.agent ? { agent: opts.agent } : {}) }),
  });
  if (res.status !== 202) {
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new Error(
      `the server on ${url} did not take the import: ${err?.error.message ?? `HTTP ${res.status}`}`,
    );
  }
  const { job } = (await res.json()) as IngestJobResponse;
  const end = Date.now() + (opts.timeoutMs ?? 3_600_000);
  let unreachable = 0;
  for (;;) {
    const st = await status();
    if (!st) {
      // The server went away with the import in it (stopped, crashed): do not wait for it.
      if (++unreachable >= UNREACHABLE_POLLS)
        throw new Error(
          `the server on ${url} stopped answering while it was importing; what it had imported so far is kept — run the import again`,
        );
    } else {
      unreachable = 0;
      // A server that restarted in between has its own job numbers: its job 1 is not ours.
      if (st.pid !== lock.pid)
        throw new Error(
          `the server on ${url} was restarted while it was importing (pid ${st.pid ?? '?'}, was ${lock.pid ?? '?'}); what it had imported so far is kept — run the import again`,
        );
      const cur = st.job;
      if (cur && cur.id === job.id && cur.kind === 'import' && cur.state !== 'running') {
        if (cur.state === 'error' || !cur.import)
          throw new Error(`the import failed in the server: ${cur.error ?? 'no result'}`);
        // The job state carries a bounded part of the report; the whole is asked for once.
        const full = await fetch(`${url}/api/ingest/import/report`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: job.id }),
        }).catch(() => null);
        const report = full?.ok ? ((await full.json()) as ImportReport) : cur.import;
        return { report, via: { serverPid: lock.pid ?? 0, url } };
      }
      if (cur && cur.id > job.id) throw new Error('the server ran another job; result lost');
      if (!cur || cur.id < job.id)
        throw new Error(`the server on ${url} no longer knows import job ${job.id}`);
    }
    if (Date.now() > end) throw new Error('timed out waiting for the server to finish the import');
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
  }
}

/** Status polls in a row that may fail before a forwarded import gives the server up. */
const UNREACHABLE_POLLS = 5;

function under(root: string, path: string): boolean {
  const r = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(r);
}

/**
 * A full rebuild may drop the whole derived layer and re-import everything in one pass only when
 * that loses nothing: after a scan (so `missing` is current), every non-superseded file must
 * belong to an enabled source and lie under a configured root, and every file whose source is
 * gone must be a Claude file whose raw archive covers it (`derivedResetLoss()` is empty).
 * Otherwise sessions are rebuilt one by one, and those that cannot be re-imported are kept
 * (design.md §5.4 step 6).
 */
async function canResetAll(storage: OpenStorage, config: ResolvedConfig): Promise<boolean> {
  const roots: Record<string, readonly string[]> = {
    'claude-code': config.claudeRoots,
    codex: config.codexRoots,
  };
  for (const f of await storage.ingest.listFiles()) {
    if (f.status === 'superseded') continue;
    // An imported file is re-read from its recorded path by any scan, whatever the roots are.
    if (f.imported) continue;
    const rs = roots[f.agent] ?? [];
    if (!rs.some((r) => resolve(r) === resolve(f.rootPath) && under(resolve(r), resolve(f.path))))
      return false;
  }
  return (await storage.ingest.derivedResetLoss()).length === 0;
}

export interface RebuildOptions {
  /**
   * `rebuild --reset-derived`: drop the derived layer even when sessions would be lost (their
   * sources are gone without a complete raw archive); `notice` hears how many first.
   */
  resetDerived?: boolean;
  notice?: (line: string) => void;
}

/** Rebuilds one session (or every known session) from its source files. */
export function runRebuild(
  config: ResolvedConfig,
  session?: string,
  opts: RebuildOptions = {},
): Promise<OnceReport> {
  const t0 = Date.now();
  const resetAll = async (x: Session): Promise<OnceReport> => {
    // Same result as rebuilding each session, without deleting rows one session at a time.
    await x.storage.ingest.resetDerived();
    // A lost session can come back as a row without steps (a surviving subagent links to it):
    // that placeholder is written `source_missing` in the batch that creates it, so no later
    // step (one a crash could skip) has to fix its status.
    const r = await x.coordinator().scanOnce();
    const ids = new Set(r.results.map((y) => y.sessionId).filter(Boolean));
    const outcomes: OnceReport['outcomes'] = { rebuilt: ids.size + r.archiveRebuilt };
    return {
      files: r.files,
      outcomes,
      errors: x.errors,
      sessions: outcomes.rebuilt ?? 0,
      ms: Date.now() - t0,
    };
  };
  if (opts.resetDerived) {
    if (session) throw new Error('--reset-derived rebuilds every session; drop the session id');
    let lost: string[] = [];
    return withCoordinator(
      config,
      async (_c, x) => {
        const r = await resetAll(x);
        // The loss was announced before the reset: the scan's "was not rebuilt" for the same
        // sessions (their archive cannot stand in) is not said a second time.
        const again = (m: string) =>
          lost.some((id) => m.startsWith(`session ${id} was not rebuilt`));
        return { ...r, errors: r.errors.filter((m) => !again(m)) };
      },
      { resetDerived: 'force' },
      async (s) => {
        lost = await s.ingest.derivedResetLoss();
        opts.notice?.(
          `resetting the derived layer: ${lost.length} session(s) will be lost (sources gone without a complete raw archive)${lost.length > 0 ? `: ${lost.slice(0, 10).join(', ')}${lost.length > 10 ? ', …' : ''}` : ''}`,
        );
      },
    );
  }
  return withCoordinator(config, async (c, x) => {
    const scan = await c.scanOnce();
    if (!session && (await canResetAll(x.storage, config))) return resetAll(x);
    const { errors } = x;
    const ids = session
      ? [toSessionId(session)]
      : [...new Set(scan.results.map((y) => y.sessionId).filter((y) => y !== undefined))];
    const outcomes: OnceReport['outcomes'] = {};
    for (const id of ids) {
      try {
        await c.rebuild(id);
        outcomes.rebuilt = (outcomes.rebuilt ?? 0) + 1;
      } catch (e) {
        // A missing source file whose raw archive has a gap cannot be rebuilt (design.md §5.4.6).
        if (!(e instanceof SourceMissingError)) throw e;
        outcomes.skipped = (outcomes.skipped ?? 0) + 1;
        // The startup check may already have reported the same session.
        if (!errors.includes(e.message)) errors.push(e.message);
      }
    }
    return { files: scan.files, outcomes, errors, sessions: ids.length, ms: Date.now() - t0 };
  });
}

/** What `rebuild --raw-bodies` did. */
export interface RawBodiesRestoreReport extends RawBodyRestore {
  dir: string | null;
  /** Bodies of pruned sessions: never restored. */
  pruned: number;
  /** The age limit that applied (0: none). */
  maxAgeDays: number;
  errors: string[];
  ms: number;
}

/**
 * `agent-observer rebuild --raw-bodies` (design.md §5.6): the way back after a wrong clock or
 * a mistaken `retention.rawBodies.maxAgeDays`. Raw bodies whose content was dropped for their
 * age, or given up for a missing file, are read again from the directory (nothing there is
 * ever deleted) when they are within the current limit and their files are there. Bodies of
 * pruned sessions stay as they are. Under the writer lock, like every rebuild.
 */
export function runRestoreRawBodies(config: ResolvedConfig): Promise<RawBodiesRestoreReport> {
  const t0 = Date.now();
  return withCoordinator(config, async (_c, x) => {
    const total: RawBodyRestore = { active: false, checked: 0, restored: 0, tooOld: 0, noFiles: 0 };
    for (const cfg of rawBodiesOf(config)) {
      const r = await restoreRawBodies({ repo: x.storage.ingest }, cfg);
      total.active ||= r.active;
      total.checked += r.checked;
      total.restored += r.restored;
      total.tooOld += r.tooOld;
      total.noFiles += r.noFiles;
    }
    const stats = await x.storage.query.getRawBodyStats();
    return {
      ...total,
      dir: config.rawBodiesDir,
      pruned: stats.pruned,
      maxAgeDays: config.retention.rawBodiesMaxAgeDays ?? 0,
      errors: x.errors,
      ms: Date.now() - t0,
    };
  });
}

/** One line for `rebuild --raw-bodies` (counts only). */
export function formatRestoreReport(r: RawBodiesRestoreReport): string {
  if (!r.active)
    return `raw bodies: nothing to read (${r.dir ?? 'the Claude Code source is off'}${r.dir ? ' has no index.jsonl' : ''})`;
  const limit = r.maxAgeDays > 0 ? `the ${r.maxAgeDays}-day limit` : 'any limit (there is none)';
  return (
    `raw bodies: restored ${r.restored} of ${r.checked} looked at (expired, or with a file gone); ` +
    `${r.tooOld} still older than ${limit}, ${r.noFiles} without their files in the directory; ` +
    `${r.pruned} of pruned sessions are not restored; in ${r.ms} ms`
  );
}

/**
 * One line for `ingest --once`. What became of the raw bodies read in this run is said in
 * words: a body whose file is not there is waited for while its call is less than ten minutes
 * old (by the index line's time), and counted as "file not there" after that. Which of the two
 * depends only on that time and the clock.
 */
export function formatOnceReport(r: OnceReport): string {
  const b = r.rawBodies;
  const bodies =
    b && b.lines + b.stored + b.pending + b.missing > 0
      ? `; raw bodies: ${b.lines} index line(s) read, ${b.stored} stored` +
        (b.pending > 0
          ? `, ${b.pending} waiting for a file (calls less than 10 minutes old)`
          : '') +
        (b.missing > 0 ? `, ${b.missing} with a file not there (given up)` : '') +
        (b.expired > 0 ? `, ${b.expired} already past their retention (not read)` : '') +
        (b.final > 0 ? `, ${b.final} dropped earlier (not read again)` : '')
      : '';
  return (
    `${r.files} files, ${r.sessions} sessions in ${r.ms} ms: ${JSON.stringify(r.outcomes)}` +
    (r.reopened
      ? `; ${r.reopened} session file(s) whose session had ended without a final flush were read once more`
      : '') +
    bodies +
    (r.rawBodiesExpired
      ? `; dropped the stored content of ${r.rawBodiesExpired} raw API bodies past their retention (their files are not touched)`
      : '')
  );
}

/**
 * `agent-observer prune [--dry-run]` (design.md §5.6). The real run takes the writer lock (stop
 * `serve` first, or let its schedule prune); the dry run only reads, on a read-only
 * connection, so it also works next to a running server.
 */
export async function runPrune(
  config: ResolvedConfig,
  opts: { dryRun?: boolean; now?: number } = {},
): Promise<PruneReport> {
  const policy: RetentionPolicy = {
    ...config.retention,
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
  if (opts.dryRun) {
    if (!existsSync(config.dbPath)) throw new Error(`${config.dbPath} does not exist`);
    const storage = await openStorage(config, { readOnly: true });
    try {
      await storage.migrate();
      return await storage.ingest.prune(policy);
    } finally {
      await storage.close();
    }
  }
  const lock = acquireWriterLock(config.dbPath);
  try {
    const storage = await openStorage(config);
    try {
      await storage.migrate();
      return await storage.ingest.prune(policy);
    } finally {
      await storage.close();
    }
  } finally {
    lock.release();
  }
}

/** One-line summary of a prune report (counts and bytes only). */
export function formatPruneReport(r: PruneReport): string {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
  const age = r.trees.filter((t) => t.reason === 'age').length;
  const size = r.trees.length - age;
  return `${r.dryRun ? 'would prune' : 'pruned'} ${r.prunedSessions.length} session(s) in ${r.trees.length} tree(s) (${age} by age, ${size} by size): ${r.rawBodiesExpired} raw API bodies past their retention, ${r.blobsRemoved} blobs, ${r.rawChunksRemoved} raw chunks, ${r.searchDocsRemoved} search docs; database ${mb(r.bytesBefore)} → ${r.dryRun ? '~' : ''}${mb(r.bytesAfter)}${r.dryRun ? ' (estimate)' : `, ${mb(r.bytesReleased)} released to the file system`}`;
}
