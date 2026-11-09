/**
 * worker_thread side of the ingest host (architecture.md §4). The concrete storage is chosen by
 * the server, which owns the worker entry file and passes a factory here; ingest itself only
 * knows the storage interfaces.
 *
 * Messages (typed): host → worker `start | scan | job | rebuild | prune | stop`;
 * worker → host `ready | changes | progress | error | error-cleared | pruned | backfill |
 * job-done | stopped`. `start` is the live mode (first scan, then watch and poll); a worker that
 * is never sent `start` only does the jobs it is given (manual mode, design.md §5.4 step 8). `changes` messages are coalesced (`coalesceChanges`): during a first import the
 * worker commits a batch every ~50 ms, and the main thread only needs to know which sessions
 * changed and the latest change_log seq (it reads the entries from change_log for SSE).
 */
import { parentPort } from 'node:worker_threads';
import type { AgentKind, ImportReport, ScanSummary, SessionId } from '@agent-observer/model';
import type {
  ChangeSet,
  PruneReport,
  RetentionPolicy,
  SessionChange,
  Storage,
} from '@agent-observer/storage';
import {
  Coordinator,
  type IngestProgress,
  type IngestRoots,
  type QuarantinedFile,
  summarizeScan,
} from './coordinator';
import type { RawBodiesConfig } from './raw-bodies';
import type { RetentionSchedule } from './retention';

export interface IngestWorkerConfig {
  roots: IngestRoots;
  claudeSessionsDirs?: string[];
  pollIntervalMs?: number;
  /** Files that crashed an earlier worker (`CoordinatorOptions.quarantine`). */
  quarantine?: QuarantinedFile[];
  /** Scheduled retention prune (`CoordinatorOptions.retention`). */
  retention?: RetentionSchedule;
  /** Raw-bodies directories (`CoordinatorOptions.rawBodies`). */
  rawBodies?: RawBodiesConfig[];
}

/**
 * A requested piece of work (design.md §5.4 step 8): one full scan, or an explicit import.
 * `settle` also waits for the search backfill and remask (a one-shot run, where no background
 * maintenance follows).
 */
export type IngestJob =
  | { kind: 'scan'; settle?: boolean }
  | { kind: 'import'; paths: string[]; agent?: AgentKind; settle?: boolean };

export type IngestJobResult =
  | { kind: 'scan'; summary: ScanSummary }
  | { kind: 'import'; report: ImportReport };

export async function runIngestJob(c: Coordinator, job: IngestJob): Promise<IngestJobResult> {
  const result: IngestJobResult =
    job.kind === 'scan'
      ? { kind: 'scan', summary: summarizeScan(await c.scanOnce()) }
      : { kind: 'import', report: await c.importPaths(job.paths, job.agent) };
  if (job.settle) await c.settle();
  return result;
}

export type HostToWorker =
  | { type: 'start' }
  | { type: 'scan' }
  | { type: 'job'; id: number; job: IngestJob }
  | { type: 'rebuild'; sessionId: SessionId }
  | { type: 'prune'; id: number; policy: RetentionPolicy }
  | { type: 'stop' }
  /** The server's account values (design.md §6): memory only, never persisted. */
  | { type: 'private-values'; values: string[] };

export type WorkerToHost =
  | { type: 'ready' }
  | { type: 'changes'; changes: ChangeSet }
  | { type: 'progress'; progress: IngestProgress }
  | { type: 'error'; message: string; path?: string }
  | { type: 'error-cleared'; path: string }
  /** A log line that is not an error. */
  | { type: 'notice'; message: string }
  /** A prune finished: scheduled (`id` absent) or requested by a `prune` message. */
  | { type: 'pruned'; id?: number; report?: PruneReport; error?: string }
  | { type: 'backfill'; indexed: number; done: boolean }
  | { type: 'job-done'; id: number; result?: IngestJobResult; error?: string }
  | { type: 'stopped' };

/**
 * Merges ChangeSets committed within `windowMs` into one: the latest row per session and the
 * highest change_log seq; the entries themselves are dropped (readers take them from the log).
 */
export function coalesceChanges(
  flush: (changes: ChangeSet) => void,
  windowMs = 50,
): { push(changes: ChangeSet): void; flush(): void } {
  let sessions = new Map<string, SessionChange>();
  let last = 0;
  let timer: NodeJS.Timeout | undefined;
  const out = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (sessions.size === 0 && last === 0) return;
    const cs: ChangeSet = { sessions: [...sessions.values()], changes: [], lastChangeSeq: last };
    sessions = new Map();
    last = 0;
    flush(cs);
  };
  return {
    push(changes) {
      for (const s of changes.sessions) {
        const prev = sessions.get(s.sessionId);
        if (!prev || prev.revision <= s.revision) sessions.set(s.sessionId, s);
      }
      last = Math.max(last, changes.lastChangeSeq);
      timer ??= setTimeout(out, windowMs);
    },
    flush: out,
  };
}

/** Runs the coordinator against `storage`, driven by messages on `port`. */
export async function serveIngest(
  storage: Storage,
  config: IngestWorkerConfig,
  port: {
    postMessage(m: WorkerToHost): void;
    on(e: 'message', l: (m: HostToWorker) => void): unknown;
    /** Closing the port lets the worker thread exit once stopped. */
    close?(): void;
  },
): Promise<void> {
  const send = (m: WorkerToHost) => port.postMessage(m);
  await storage.migrate();
  const changes = coalesceChanges((c) => send({ type: 'changes', changes: c }));
  const coordinator = new Coordinator({
    repo: storage.ingest,
    roots: config.roots,
    ...(config.claudeSessionsDirs !== undefined
      ? { claudeSessionsDirs: config.claudeSessionsDirs }
      : {}),
    ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
    ...(config.quarantine !== undefined ? { quarantine: config.quarantine } : {}),
    ...(config.retention !== undefined ? { retention: config.retention } : {}),
    ...(config.rawBodies !== undefined ? { rawBodies: config.rawBodies } : {}),
    onChanges: (c) => changes.push(c),
    onPrune: (report) => send({ type: 'pruned', report }),
    onBackfill: (p) => send({ type: 'backfill', ...p }),
    onProgress: (progress) => send({ type: 'progress', progress }),
    onError: (message, path) => send({ type: 'error', message, ...(path ? { path } : {}) }),
    onErrorCleared: (path) => send({ type: 'error-cleared', path }),
    onNotice: (message) => send({ type: 'notice', message }),
  });
  const fail = (e: unknown) =>
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  port.on('message', (m) => {
    switch (m.type) {
      case 'start':
        coordinator.start().catch(fail);
        break;
      case 'scan':
        coordinator.scanOnce().catch(fail);
        break;
      case 'job':
        runIngestJob(coordinator, m.job).then(
          (result) => {
            // Its changes first, so the host hears of the rows before it hears "done".
            changes.flush();
            send({ type: 'job-done', id: m.id, result });
          },
          (e: unknown) =>
            send({
              type: 'job-done',
              id: m.id,
              error: e instanceof Error ? e.message : String(e),
            }),
        );
        break;
      case 'rebuild':
        coordinator.rebuild(m.sessionId).catch(fail);
        break;
      case 'prune':
        coordinator.prune(m.policy).then(
          (report) => send({ type: 'pruned', id: m.id, report }),
          (e: unknown) =>
            send({ type: 'pruned', id: m.id, error: e instanceof Error ? e.message : String(e) }),
        );
        break;
      case 'private-values':
        coordinator.setPrivateValues(m.values);
        break;
      case 'stop':
        coordinator
          .stop()
          .then(() => changes.flush())
          .then(() => storage.close())
          .then(() => {
            send({ type: 'stopped' });
            port.close?.();
          })
          .catch(fail);
        break;
    }
  });
  send({ type: 'ready' });
}

/** Entry point for a worker file: `runIngestWorker((cfg) => createXStorage(...), workerData)`. */
export async function runIngestWorker(
  makeStorage: () => Promise<Storage> | Storage,
  config: IngestWorkerConfig,
): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('runIngestWorker must run inside a worker_thread');
  try {
    await serveIngest(await makeStorage(), config, port);
  } catch (e) {
    port.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
}
