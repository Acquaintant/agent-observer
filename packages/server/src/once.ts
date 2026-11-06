/** One-shot commands: `ingest --once`, `rebuild` and `prune` (architecture.md §3.9). */

import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { Coordinator, type FileTaskOutcome } from '@agent-observer/ingest';
import { type SessionId, toSessionId } from '@agent-observer/model';
import {
  type MigrateOptions,
  type PruneReport,
  type RetentionPolicy,
  SourceMissingError,
} from '@agent-observer/storage';
import { accountSources, learnAccountValues } from './account-sources';
import type { ResolvedConfig } from './config';
import { openStorage } from './storage';
import { acquireWriterLock } from './writer-lock';

export interface OnceReport {
  files: number;
  outcomes: Partial<Record<FileTaskOutcome, number>>;
  errors: string[];
  sessions: number;
  ms: number;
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
    const r = await c.scanOnce();
    const outcomes: OnceReport['outcomes'] = {};
    for (const x of r.results) outcomes[x.outcome] = (outcomes[x.outcome] ?? 0) + 1;
    // Sessions whose missing sources were re-imported from the raw archive (design.md §5.4.6).
    if (r.archiveRebuilt > 0) outcomes.rebuilt = (outcomes.rebuilt ?? 0) + r.archiveRebuilt;
    const sessions = new Set(r.results.map((x) => x.sessionId).filter(Boolean)).size;
    return { files: r.files, outcomes, errors, sessions, ms: Date.now() - t0 };
  });
}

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
  let lost: SessionId[] = [];
  const resetAll = async (x: Session): Promise<OnceReport> => {
    // Same result as rebuilding each session, without deleting rows one session at a time.
    await x.storage.ingest.resetDerived();
    const r = await x.coordinator().scanOnce();
    // `--reset-derived` only: a lost session can come back as a row without steps (a surviving
    // subagent links to it); it reads as source_missing, not as an empty ended session.
    if (lost.length > 0) await x.storage.ingest.setSessionStatus(lost, 'source_missing');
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
    return withCoordinator(
      config,
      (_c, x) => resetAll(x),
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
  return `${r.dryRun ? 'would prune' : 'pruned'} ${r.prunedSessions.length} session(s) in ${r.trees.length} tree(s) (${age} by age, ${size} by size): ${r.blobsRemoved} blobs, ${r.rawChunksRemoved} raw chunks, ${r.searchDocsRemoved} search docs; database ${mb(r.bytesBefore)} → ${r.dryRun ? '~' : ''}${mb(r.bytesAfter)}${r.dryRun ? ' (estimate)' : `, ${mb(r.bytesReleased)} released to the file system`}`;
}
