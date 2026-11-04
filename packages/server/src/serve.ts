/** `agent-observer serve`: migrate, start ingest, serve the API (and web UI) on loopback. */
import type { AddressInfo } from 'node:net';
import { DEFAULT_ADAPTERS } from '@agent-observer/ingest';
import { serve } from '@hono/node-server';
import { accountSources, learnAccountValues } from './account-sources';
import { createApp, loopbackHosts } from './app';
import { LISTEN_HOST, type ResolvedConfig } from './config';
import { IngestHost } from './ingest-host';
import { migrateStorage, openStorage } from './storage';
import { acquireWriterLock } from './writer-lock';

export interface ServeOptions {
  config: ResolvedConfig;
  /** Built web UI directory. */
  webDir?: string;
  /** Skip ingest (serve what is already in the database). */
  noIngest?: boolean;
  /** Force where ingest runs (default: worker when built). */
  ingestMode?: 'worker' | 'thread';
  log?: (line: string) => void;
}

export interface RunningServer {
  url: string;
  port: number;
  ingest: IngestHost | null;
  close(): Promise<void>;
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const { config } = opts;
  const log = opts.log ?? (() => {});
  // The ingest worker is this process's writer; a read-only server (--no-ingest) takes no lock.
  const lock = opts.noIngest ? null : acquireWriterLock(config.dbPath);
  let reader: Awaited<ReturnType<typeof openStorage>>;
  try {
    await migrateStorage(config);
    reader = await openStorage(config, { readOnly: true });
    await reader.migrate();
  } catch (e) {
    lock?.release();
    throw e;
  }
  const ingest = opts.noIngest
    ? null
    : new IngestHost({
        dbPath: config.dbPath,
        config: {
          roots: { claudeCode: config.claudeRoots, codex: config.codexRoots },
          claudeSessionsDirs: config.claudeSessionsDirs,
          pollIntervalMs: config.pollIntervalMs,
        },
        ...(opts.ingestMode ? { mode: opts.ingestMode } : {}),
        onError: (m) => log(`ingest: ${m}`),
      });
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
    if (masked.size !== before) extraPrivate = [...masked];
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
    status: () => ({
      startedAt,
      ingest: ingest?.status ?? null,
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
    await reader.close();
    lock?.release();
    throw e;
  });
  const port = (server.address() as AddressInfo).port;
  hosts = loopbackHosts(port);
  await ingest?.start();
  const url = `http://${LISTEN_HOST}:${port}/`;
  log(`listening on ${url} (db ${config.dbPath}, ingest ${ingest?.status.mode ?? 'off'})`);
  return {
    url,
    port,
    ingest,
    async close() {
      clearInterval(relearn);
      await ingest?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await reader.close();
      lock?.release();
    },
  };
}
