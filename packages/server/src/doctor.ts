/**
 * `agent-observer doctor`: checks roots (Claude Code transcripts; Codex rollouts, `.jsonl` vs
 * `.jsonl.zst`, copies of the same thread), database, Node version and Claude's cleanup period.
 */

import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { DEFAULT_ADAPTERS, fileOfCheckpoint, sessionIdForFile } from '@agent-observer/ingest';
import type { DiscoveredFile, IngestMode } from '@agent-observer/model';
import { discoverClaude, discoverCodex, pickCodexPrimaries } from '@agent-observer/source';
import {
  DerivedResetBlockedError,
  originalPath,
  type QueryRepository,
  type RawBodyStats,
  REPLACED_PATH_PREFIX,
} from '@agent-observer/storage';
import { accountSources, learnAccountValues } from './account-sources';
import { MUTATION_HEADER } from './app';
import { cleanupReminder, cleanupSettingsPaths, readCleanupPeriod } from './cleanup';
import { LISTEN_HOST, type ResolvedConfig } from './config';
import { formatPruneReport } from './once';
import { rawBodiesStatus } from './raw-bodies-status';
import { readServerToken } from './server-token';
import { openStorage } from './storage';
import { writerLockOwner } from './writer-lock';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, LISTEN_HOST, () => s.close(() => resolve(true)));
  });
}

/**
 * The server for this database on the configured port, when there is one, with the mode it is
 * in now (which a runtime switch may have changed; the config only says how it starts). "For
 * this database": it holds the writer lock, or (a manual-mode server holds none while idle) it
 * accepts the token found next to the database.
 */
async function runningServer(
  config: ResolvedConfig,
): Promise<{ pid: number; mode: IngestMode } | null> {
  const url = `http://${LISTEN_HOST}:${config.port}`;
  const opts = () => ({ signal: AbortSignal.timeout(1500) });
  try {
    const r = await fetch(`${url}/api/status`, opts());
    const st = (await r.json()) as { pid?: unknown; ingestMode?: unknown };
    if (typeof st.pid !== 'number' || (st.ingestMode !== 'live' && st.ingestMode !== 'manual'))
      return null;
    const found = { pid: st.pid, mode: st.ingestMode as IngestMode };
    if (writerLockOwner(config.dbPath) === st.pid) return found;
    const token = readServerToken(config.dbPath);
    if (!token) return null;
    // Asks for a report that does not exist: 404 from the server whose token this is, 401
    // from any other.
    const probe = await fetch(`${url}/api/ingest/import/report`, {
      ...opts(),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [MUTATION_HEADER]: '1',
        authorization: `Bearer ${token}`,
      },
      body: '{"id":0}',
    });
    return probe.status === 404 ? found : null;
  } catch {
    return null;
  }
}

const NO_BODIES: RawBodyStats = {
  indexLines: 0,
  badLines: 0,
  linked: 0,
  unlinked: 0,
  expired: 0,
  pruned: 0,
  missing: 0,
  pending: 0,
  firstAt: null,
  lastAt: null,
  lastExpiry: null,
  storedBytes: 0,
  fileNames: [],
};

/**
 * Claude Code's raw API bodies (design.md §4.4): whether they arrive, the line to set (never
 * set by agent-observer), and the directory, which is the user's to clean.
 */
async function rawBodiesChecks(
  config: ResolvedConfig,
  query: Pick<QueryRepository, 'getRawBodyStats'> | null,
): Promise<DoctorCheck[]> {
  if (config.rawBodiesDir === null) return [];
  const st = await rawBodiesStatus(config, query ?? { getRawBodyStats: async () => NO_BODIES });
  const how =
    `set \`${st.envLine}\` in your shell profile, or ${st.settingsLine} in ~/.claude/settings.json ` +
    '(user or managed settings only; project settings are ignored). agent-observer never sets it. ' +
    'Undocumented: may change between Claude Code versions';
  const b = st.bodies;
  const day = (ms: number | null) => (ms === null ? '?' : new Date(ms).toISOString().slice(0, 10));
  // The stored content is dropped by itself at that age (at the end of every scan); the files
  // in the directory never are.
  const kept =
    st.maxAgeDays > 0
      ? `stored content is dropped automatically after ${st.maxAgeDays} day(s) (retention.rawBodies.maxAgeDays; 0 keeps it forever), last: ${
          st.lastExpiry
            ? `${new Date(st.lastExpiry.at).toISOString()} (${st.lastExpiry.bodies} call(s))`
            : 'nothing dropped yet'
        }`
      : 'stored content is kept forever (retention.rawBodies.maxAgeDays is 0)';
  // Raising the limit does not bring dropped content back by itself.
  const back =
    b.expired + b.missing > 0
      ? ' To read expired or given-up bodies again from the files still in the directory (after a wrong clock or a limit set too low), run `agent-observer rebuild --raw-bodies`.'
      : '';
  const counts =
    `${b.linked} linked, ${b.unlinked} not linked to a step, ` +
    `${b.expired} past their retention, ${b.pruned} dropped with a pruned session, ${b.missing} with a file gone, ${b.pending} waiting for a file`;
  if (!st.exists || (st.indexLines === 0 && st.files === 0)) {
    // Nothing arrives now; what was captured before is still in the database.
    const total = b.linked + b.unlinked + b.expired + b.pruned + b.missing + b.pending;
    const stored =
      total > 0
        ? ` ${total} call(s) captured earlier are still stored (${day(st.firstAt)} to ${day(st.lastAt)}): ${counts}; ${(st.storedBytes / 1024 / 1024).toFixed(1)} MiB in the database; ${kept}.${back}`
        : '';
    return [
      {
        name: 'raw bodies',
        status: 'ok',
        detail: `not capturing (${st.dir}${st.exists ? ' is empty' : ' does not exist'}).${stored} Optional: to record Claude Code's raw API requests and responses, create the directory and ${how}`,
      },
    ];
  }
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
  const out: DoctorCheck[] = [
    {
      name: 'raw bodies',
      status: 'ok',
      detail:
        `${st.dir}: ${st.files} file(s), ${mb(st.bytes)} — agent-observer never deletes anything there; it is yours to clean. ` +
        `${st.indexLines} index line(s) read; bodies: ${counts}; ` +
        `${mb(st.storedBytes)} in the database; ${kept}.${back} Capture is on when you ${how}`,
    },
  ];
  if (st.badLines > 0 || st.unindexed > 0) {
    out.push({
      name: 'raw bodies',
      status: 'warn',
      detail: `${st.badLines} index line(s) could not be read (skipped), ${st.unindexed} body file(s) are named by no index line (not imported): the format may have changed in this Claude Code version`,
    });
  }
  return out;
}

export async function runDoctor(config: ResolvedConfig): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  out.push({
    name: 'node',
    status: major >= 24 ? 'ok' : 'fail',
    detail: `v${process.versions.node}${major >= 24 ? '' : ' (need >= 24)'}`,
  });
  out.push({
    name: 'config',
    status: 'ok',
    detail: config.configPath ?? 'defaults (no config file)',
  });
  out.push({
    name: 'ingest mode',
    status: 'ok',
    detail:
      config.ingestMode === 'manual'
        ? 'manual (ingest.mode): serve watches nothing; scan from the page, or run `ingest --once`'
        : 'live (ingest.mode): serve watches the roots; `serve --manual` starts it in manual mode',
  });
  if (config.ingestMode === 'manual' && config.retentionSchedule !== null) {
    out.push({
      name: 'retention',
      status: 'warn',
      detail:
        'retention.auto is on, but automatic pruning only runs in live mode: with ingest.mode manual nothing is pruned until you run `agent-observer prune`',
    });
  }

  for (const root of config.claudeRoots) {
    if (!existsSync(root)) {
      out.push({ name: 'claude-code root', status: 'warn', detail: `${root} does not exist` });
      continue;
    }
    const files = await discoverClaude(root);
    const subs = files.filter((f) => f.role === 'subagent').length;
    out.push({
      name: 'claude-code root',
      status: 'ok',
      detail: `${root}: ${files.length - subs} transcripts, ${subs} subagent transcripts`,
    });
  }
  // Claude Code's cleanup period: read (only that key), never changed (design.md Q16).
  const period = readCleanupPeriod(cleanupSettingsPaths(config.claudeRoots));
  if (config.claudeRoots.length > 0) {
    out.push({
      name: 'claude-code cleanup',
      status: period.days < 90 ? 'warn' : 'ok',
      detail: `Claude Code deletes transcripts not modified for ${period.days} days (cleanupPeriodDays, ${period.source === 'settings' ? 'from settings.json' : 'default'}); agent-observer keeps what it archived and never changes this setting`,
    });
  }
  const codex: DiscoveredFile[] = [];
  for (const root of config.codexRoots) {
    if (!existsSync(root)) {
      out.push({ name: 'codex root', status: 'warn', detail: `${root} does not exist` });
      continue;
    }
    const files = await discoverCodex(root);
    codex.push(...files);
    const zst = files.filter((f) => f.codec === 'zstd').length;
    out.push({
      name: 'codex root',
      status: 'ok',
      detail: `${root}: ${files.length} rollouts (${files.length - zst} .jsonl, ${zst} .jsonl.zst)`,
    });
  }
  if (codex.length > 0) {
    const groups = await pickCodexPrimaries(codex);
    const copies = groups.reduce((n, g) => n + g.others.length, 0);
    out.push({
      name: 'codex threads',
      status: 'ok',
      detail: `${groups.length} threads; ${copies} duplicate file(s) (.jsonl + .zst or archived copies) are merged into their thread`,
    });
  }

  // Only counts: the values themselves are never printed (design.md §6).
  const sources = accountSources(config);
  const { counts } = await learnAccountValues(sources);
  out.push({
    name: 'privacy',
    status: 'ok',
    detail: `config privacy.extraValues: ${counts['config privacy.extraValues'] ?? 0} value(s)`,
  });
  const claude = sources.find((s) => s.name === 'claude account source');
  out.push({
    name: 'claude account source',
    status: 'ok',
    detail: `${(await claude?.found?.()) ? 'found' : 'missing'}, ${counts['claude account source'] ?? 0} values`,
  });
  out.push({
    name: 'codex account',
    status: 'ok',
    detail:
      'Codex account email is not auto-detected (the Codex auth file holds tokens and is never read); add it to privacy.extraValues',
  });

  if (!existsSync(config.dbPath)) {
    out.push({
      name: 'database',
      status: 'ok',
      detail: `${config.dbPath} will be created on first start`,
    });
    out.push(...(await rawBodiesChecks(config, null)));
  } else {
    try {
      const s = await openStorage(config, { readOnly: true });
      try {
        try {
          await s.migrate();
        } catch (e) {
          if (!(e instanceof DerivedResetBlockedError)) throw e;
          out.push({
            name: 'derived layer',
            status: 'fail',
            detail: `needs a reset for this version that would lose ${e.sessions.length} session(s) (sources gone without a complete raw archive); serve and ingest refuse to start — run \`agent-observer rebuild --reset-derived\` to reset anyway`,
          });
          throw e;
        }
        const lost = await s.ingest.derivedResetLoss();
        out.push({
          name: 'derived layer',
          status: 'ok',
          detail: `current; a reset (\`rebuild --reset-derived\`, or an incompatible upgrade, which then waits for that command) would lose ${lost.length} session(s) whose sources are gone without a complete raw archive`,
        });
        const files = await s.ingest.listFiles();
        const errors = files.filter((f) => f.status === 'error');
        const sessions = await s.query.listSessions({ rootsOnly: false }, { limit: 500 });
        out.push({
          name: 'database',
          status: errors.length > 0 ? 'warn' : 'ok',
          detail: `${config.dbPath}: ${files.length} files, ${sessions.length}${sessions.length === 500 ? '+' : ''} sessions, ${errors.length} files with errors`,
        });
        out.push(...(await rawBodiesChecks(config, s.query)));
        // Files brought in by `import` (design.md §5.4 step 8): kept while their path exists.
        const all = files.filter((f) => f.imported && f.status !== 'superseded');
        if (all.length > 0) {
          // A registration whose path another session's file took is not a file any more.
          const replaced = all.filter((f) => f.path.startsWith(REPLACED_PATH_PREFIX)).length;
          const imported = all.length - replaced;
          const gone = all.filter((f) => f.status === 'missing').length - replaced;
          out.push({
            name: 'imported files',
            status: 'ok',
            detail:
              `${imported} file(s) imported from outside the roots, ${gone} of them no longer exist` +
              (replaced > 0
                ? `, ${replaced} earlier import(s) replaced by other content at the same path`
                : '') +
              ' (those sessions read as source deleted)',
          });
        }
        for (const f of errors.slice(0, 5)) {
          out.push({
            name: 'file error',
            status: 'warn',
            detail: `${originalPath(f.path)}: ${f.lastError ?? ''}`,
          });
        }
        // Missing sources parsed by an older adapter: re-imported from the raw archive at the next
        // start, unless the archive cannot stand in (design.md §5.4 step 6).
        const blocked = new Map<string, string>();
        let pending = 0;
        for (const a of DEFAULT_ADAPTERS) {
          for (const f of await s.ingest.listFiles({
            agent: a.agent,
            status: ['missing'],
            adapterVersionBelow: a.version,
          })) {
            const d = f.agent === 'claude-code' ? fileOfCheckpoint(f) : null;
            let id: string | undefined;
            try {
              id = d ? sessionIdForFile(d) : undefined;
            } catch {
              id = undefined;
            }
            if (!id) continue;
            if (await s.ingest.readRawArchive(f.fileId)) pending++;
            else
              blocked.set(
                id,
                `raw archive of ${originalPath(f.path)} has a gap or is incomplete (source deleted)`,
              );
          }
        }
        if (pending > 0 || blocked.size > 0) {
          out.push({
            name: 'archive rebuild',
            status: blocked.size > 0 ? 'warn' : 'ok',
            detail: `${pending} missing file(s) will be re-imported from the raw archive at the next start; ${blocked.size} session(s) cannot be rebuilt`,
          });
        }
        for (const [id, reason] of blocked) {
          out.push({ name: 'cannot rebuild', status: 'warn', detail: `${id}: ${reason}` });
        }
        // Sessions about to lose their Claude transcript, or that already did (design.md §5.6).
        if (config.claudeRoots.length > 0) {
          const r = await cleanupReminder(s.ingest, config.claudeRoots);
          const soon = r.expiring.filter((e) => e.deletesAt > Date.now()).length;
          const due = r.expiring.length - soon;
          out.push({
            name: 'cleanup reminder',
            status: r.expiring.length > 0 ? 'warn' : 'ok',
            detail: `${soon} session(s) lose their transcript within ${r.warnDays} days and ${due} are past the ${r.cleanupPeriodDays}-day period (deleted at Claude Code's next start); ${r.sourceMissing} session(s) already lost it — their archived copy stays here${r.oldestDeletesAt !== null ? `; next deletion ${new Date(r.oldestDeletesAt).toISOString().slice(0, 10)}` : ''}`,
          });
          for (const e of r.expiring.slice(0, 5)) {
            out.push({
              name: 'expiring transcript',
              status: 'warn',
              detail: `${e.sessionId}: ${new Date(e.deletesAt).toISOString().slice(0, 10)}`,
            });
          }
        }
        // What retention would prune now (dry run on the read-only connection; design.md §5.6).
        const pr = await s.ingest.prune({ ...config.retention, dryRun: true });
        const freed = Math.max(0, pr.bytesBefore - pr.bytesAfter);
        if (!config.retentionSchedule && pr.prunedSessions.length > 0) {
          out.push({
            name: 'retention notice',
            status: 'warn',
            detail: `清理可释放 ${(freed / 1024 / 1024).toFixed(1)} MiB（${pr.prunedSessions.length} 个会话）— 在配置中开启 retention.auto 或运行 agent-observer prune`,
          });
        }
        out.push({
          name: 'retention',
          status: 'ok',
          detail: `${formatPruneReport(pr)}; policy: older than ${config.retention.pruneAfterDays} days${
            config.retention.agents
              ? ` (${Object.entries(config.retention.agents)
                  .map(([a, v]) => `${a} ${v?.pruneAfterDays} days`)
                  .join(', ')})`
              : ''
          } or over ${(config.retention.maxDbBytes / 1024 / 1024 / 1024).toFixed(1)} GiB; automatic: ${config.retentionSchedule ? `every ${(config.retentionSchedule.intervalMs / 3_600_000).toFixed(1)} h in serve` : 'off'}`,
        });
      } finally {
        await s.close();
      }
    } catch (e) {
      // A blocked derived reset is reported once, under "derived layer".
      if (!(e instanceof DerivedResetBlockedError))
        out.push({ name: 'database', status: 'fail', detail: (e as Error).message });
    }
  }
  const free = await portFree(config.port);
  const running = free ? null : await runningServer(config);
  out.push({
    name: 'port',
    status: free || running ? 'ok' : 'warn',
    detail: running
      ? `${LISTEN_HOST}:${config.port}: agent-observer serve is running for this database (pid ${running.pid}), ingest mode now: ${running.mode}${running.mode === config.ingestMode ? '' : ` (the config says ${config.ingestMode}; switched for this run, or started with --manual)`}`
      : `${LISTEN_HOST}:${config.port}`,
  });
  return out;
}
