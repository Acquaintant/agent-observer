/**
 * `agent-observer serve`: migrate, start ingest in its mode (live or manual; design.md §5.4
 * step 8), serve the API (and web UI) on loopback.
 */
import type { AddressInfo } from 'node:net';
import { DEFAULT_ADAPTERS } from '@agent-observer/ingest';
import type { CleanupReminder, IngestMode } from '@agent-observer/model';
import { serve } from '@hono/node-server';
import { accountSources, learnAccountValues } from './account-sources';
import { createApp, loopbackHosts } from './app';
import { cleanupReminder } from './cleanup';
import { LISTEN_HOST, type ResolvedConfig, rawBodiesOf } from './config';
import { IngestControl } from './ingest-control';
import { IngestHost } from './ingest-host';
import { rawBodiesStatus } from './raw-bodies-status';
import { createServerToken, type ServerToken } from './server-token';
import { EventHub } from './sse';
import { migrateStorage, openStorage } from './storage';
import { acquireWriterLock, WriterLockError } from './writer-lock';

export interface ServeOptions {
  config: ResolvedConfig;
  /** Built web UI directory. */
  webDir?: string;
  /** Start in manual mode whatever the config says (`serve --manual`). */
  manual?: boolean;
  /** Older name of `manual` (`serve --no-ingest`). */
  noIngest?: boolean;
  /** Force where ingest runs (default: worker when built). */
  ingestMode?: 'worker' | 'thread';
  log?: (line: string) => void;
}

export interface RunningServer {
  url: string;
  port: number;
  ingest: IngestHost;
  /** Mode switch and requested scans / imports. */
  control: IngestControl;
  close(): Promise<void>;
}

/** The retention notice is recomputed at least this often (cutoffs move with time). */
const REMINDER_MAX_AGE_MS = 3_600_000;

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const { config } = opts;
  const log = opts.log ?? (() => {});
  const mode: IngestMode = opts.manual || opts.noIngest ? 'manual' : config.ingestMode;
  // The ingest worker is this process's writer. In manual mode the server holds the lock only
  // while it migrates (and later while a requested scan runs); when another writer holds it
  // now, that writer has migrated already, and an outdated schema is refused by the read-only
  // check below.
  const lock = mode === 'manual' ? null : acquireWriterLock(config.dbPath);
  let reader: Awaited<ReturnType<typeof openStorage>>;
  try {
    if (lock) await migrateStorage(config);
    else {
      let brief: ReturnType<typeof acquireWriterLock> | null = null;
      try {
        brief = acquireWriterLock(config.dbPath);
      } catch (e) {
        if (!(e instanceof WriterLockError)) throw e;
      }
      if (brief) {
        try {
          await migrateStorage(config);
        } finally {
          brief.release();
        }
      }
    }
    reader = await openStorage(config, { readOnly: true });
    await reader.migrate();
  } catch (e) {
    lock?.release();
    throw e;
  }
  // What `agent-observer import` must present to hand an import to this server (design.md §6).
  let token: ServerToken;
  try {
    token = createServerToken(config.dbPath);
  } catch (e) {
    await reader.close();
    lock?.release();
    throw e;
  }
  // Live updates (design.md §5.5): every coalesced commit pokes the hub.
  const events = new EventHub({ query: reader.query, onError: (m) => log(m) });
  const ingest = new IngestHost({
    dbPath: config.dbPath,
    config: {
      roots: { claudeCode: config.claudeRoots, codex: config.codexRoots },
      claudeSessionsDirs: config.claudeSessionsDirs,
      pollIntervalMs: config.pollIntervalMs,
      rawBodies: rawBodiesOf(config),
      // Automatic retention in the writer (design.md §5.6).
      ...(config.retentionSchedule
        ? {
            retention: {
              policy: config.retention,
              intervalMs: config.retentionSchedule.intervalMs,
            },
          }
        : {}),
    },
    ...(opts.ingestMode ? { mode: opts.ingestMode } : {}),
    onChanges: () => events.notify(),
    onPrune: (r) => {
      events.notify();
      if (r.prunedSessions.length > 0)
        log(
          `retention: pruned ${r.prunedSessions.length} session(s), ${r.blobsRemoved} blobs, ${r.rawChunksRemoved} raw chunks`,
        );
    },
    onProgress: () => pushState(),
    onError: (m) => log(`ingest: ${m}`),
    onNotice: (m) => log(m),
  });
  const control = new IngestControl({
    dbPath: config.dbPath,
    host: ingest,
    mode,
    lock,
    onState: () => {
      pushState();
      // A finished job's rows are in the change log (also when the writer told us nothing).
      events.notify();
    },
    log,
  });
  // The page follows progress, the mode and the job through one SSE event (design.md §5.5).
  const pushState = () =>
    events.progress({
      ...(ingest.status.progress ?? { phase: 'idle', filesDone: 0, filesTotal: 0 }),
      mode: control.mode,
      job: control.job,
    });
  // Claude cleanup reminder and retention notice (design.md §5.6). Recomputed only when the
  // data changed (change_log head) — at most once a minute — or after an hour (ages move on);
  // the dry run behind it yields to the event loop between trees.
  let reminder: { at: number; seq: number; value: Promise<CleanupReminder> } | null = null;
  const cleanup = async () => {
    const seq = await reader.query.lastChangeSeq();
    const age = reminder ? Date.now() - reminder.at : Number.POSITIVE_INFINITY;
    if (!reminder || age > REMINDER_MAX_AGE_MS || (seq !== reminder.seq && age > 60_000)) {
      const next = {
        at: Date.now(),
        seq,
        value: (async (): Promise<CleanupReminder> => {
          const r = await cleanupReminder(reader.ingest, config.claudeRoots);
          // Dry run on the read-only connection: what retention would free now.
          const dry = await reader.ingest.prune({ ...config.retention, dryRun: true });
          return {
            ...r,
            retention: {
              autoPrune: config.retentionSchedule !== null,
              sessions: dry.prunedSessions.length,
              bytes: Math.max(0, dry.bytesBefore - dry.bytesAfter),
            },
          };
        })(),
      };
      reminder = next;
      next.value.catch(() => {
        if (reminder === next) reminder = null;
      });
    }
    return reminder.value;
  };
  const startedAt = Date.now();
  let hosts: readonly string[] = [];
  // Values to mask besides the store's (design.md §6); kept in memory only.
  // Re-learned on every poll (the Claude source re-reads its file only when its mtime changed)
  // and grow-only for the life of the process: an old account stays masked after a logout or
  // an account switch.
  const sources = accountSources(config);
  const masked = new Set<string>();
  let extraPrivate: string[] = [];
  const learn = async () => {
    const { values } = await learnAccountValues(sources, (name) =>
      log(`privacy: account source ${name} failed`),
    );
    const before = masked.size;
    for (const v of values) masked.add(v);
    if (masked.size !== before) {
      extraPrivate = [...masked];
      // The writer masks search docs with them too (design.md §5.3), in its memory only.
      ingest.setPrivateValues(extraPrivate);
    }
  };
  await learn();
  const relearn = setInterval(() => {
    learn().catch(() => {});
  }, config.pollIntervalMs);
  relearn.unref();
  const app = createApp({
    allowedHosts: () => hosts,
    extraPrivateValues: () => extraPrivate,
    query: reader.query,
    blobs: reader.blobs,
    events,
    cleanup,
    rawBodies: () => rawBodiesStatus(config, reader.query),
    ingest: {
      scan: () => control.request({ kind: 'scan' }),
      import: (paths, agent) =>
        control.request({ kind: 'import', paths, ...(agent ? { agent } : {}) }),
      importReport: (id) => control.importReport(id),
      setMode: (m) => control.setMode(m),
      token: token.token,
    },
    status: () => ({
      startedAt,
      // Lets `agent-observer import` check that the server it found is the lock's owner.
      pid: process.pid,
      ingestMode: control.mode,
      job: control.job,
      ingest: ingest.status,
      // Current parser versions: sessions below them were parsed by an older adapter.
      adapterVersions: Object.fromEntries(DEFAULT_ADAPTERS.map((a) => [a.agent, a.version])),
    }),
    ...(opts.webDir ? { webDir: opts.webDir } : {}),
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, hostname: LISTEN_HOST, port: config.port }, () =>
      resolve(s),
    );
    s.once('error', reject);
  }).catch(async (e: unknown) => {
    clearInterval(relearn);
    events.close();
    await reader.close();
    token.remove();
    lock?.release();
    throw e;
  });
  const port = (server.address() as AddressInfo).port;
  hosts = loopbackHosts(port);
  await control.start();
  const url = `http://${LISTEN_HOST}:${port}/`;
  log(
    `listening on ${url} (db ${config.dbPath}, ingest ${mode}${mode === 'live' ? `, ${ingest.status.mode}` : ''})`,
  );
  return {
    url,
    port,
    ingest,
    control,
    async close() {
      clearInterval(relearn);
      events.close();
      await control.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await reader.close();
      token.remove();
    },
  };
}
