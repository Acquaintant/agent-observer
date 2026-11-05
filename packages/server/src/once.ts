/** One-shot commands: `ingest --once`, `rebuild` and `prune` (architecture.md §3.9). */

import { existsSync } from 'node:fs';
import { Coordinator, type FileTaskOutcome } from '@agent-observer/ingest';
import { toSessionId } from '@agent-observer/model';
import {
  type PruneReport,
  type RetentionPolicy,
  SourceMissingError,
} from '@agent-observer/storage';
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

async function withCoordinator<T>(
  config: ResolvedConfig,
  fn: (c: Coordinator, errors: string[]) => Promise<T>,
): Promise<T> {
  const lock = acquireWriterLock(config.dbPath);
  let storage: Awaited<ReturnType<typeof openStorage>>;
  try {
    storage = await openStorage(config);
  } catch (e) {
    lock.release();
    throw e;
  }
  try {
    await storage.migrate();
    const errors: string[] = [];
    const c = new Coordinator({
      repo: storage.ingest,
      roots: { claudeCode: config.claudeRoots, codex: config.codexRoots },
      claudeSessionsDirs: config.claudeSessionsDirs,
      onError: (m) => errors.push(m),
    });
    return await fn(c, errors);
  } finally {
    await storage.close();
    lock.release();
  }
}

export function runIngestOnce(config: ResolvedConfig): Promise<OnceReport> {
  const t0 = Date.now();
  return withCoordinator(config, async (c, errors) => {
    const r = await c.scanOnce();
    const outcomes: OnceReport['outcomes'] = {};
    for (const x of r.results) outcomes[x.outcome] = (outcomes[x.outcome] ?? 0) + 1;
    // Sessions whose missing sources were re-imported from the raw archive (design.md §5.4.6).
    if (r.archiveRebuilt > 0) outcomes.rebuilt = (outcomes.rebuilt ?? 0) + r.archiveRebuilt;
    const sessions = new Set(r.results.map((x) => x.sessionId).filter(Boolean)).size;
    return { files: r.files, outcomes, errors, sessions, ms: Date.now() - t0 };
  });
}

/** Rebuilds one session (or every known session) from its source files. */
export function runRebuild(config: ResolvedConfig, session?: string): Promise<OnceReport> {
  const t0 = Date.now();
  return withCoordinator(config, async (c, errors) => {
    const scan = await c.scanOnce();
    const ids = session
      ? [toSessionId(session)]
      : [...new Set(scan.results.map((x) => x.sessionId).filter((x) => x !== undefined))];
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
