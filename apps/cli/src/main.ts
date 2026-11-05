#!/usr/bin/env node
/**
 * `agent-observer` command (architecture.md §3.9):
 *
 *   agent-observer [serve] [--port 3090] [--db <path>] [--no-open]
 *   agent-observer ingest --once
 *   agent-observer rebuild [<session>]
 *   agent-observer prune [--dry-run]
 *   agent-observer doctor
 *
 * Common flags: --config <path> (default ~/.agent-observer/config.json), --db, --port.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ConfigError,
  type ConfigFlags,
  formatPruneReport,
  loadConfig,
  runDoctor,
  runIngestOnce,
  runPrune,
  runRebuild,
  startServer,
} from '@agent-observer/server';

const USAGE = `usage:
  agent-observer [serve] [--port <n>] [--db <path>] [--config <path>] [--no-open] [--no-ingest]
  agent-observer ingest --once [--db <path>] [--config <path>]
  agent-observer rebuild [<session-id>] [--db <path>] [--config <path>]
  agent-observer prune [--dry-run] [--db <path>] [--config <path>]
  agent-observer doctor [--db <path>] [--config <path>]
`;

interface Args {
  command: 'serve' | 'ingest' | 'rebuild' | 'prune' | 'doctor' | 'help';
  positional: string[];
  flags: ConfigFlags;
  open: boolean;
  ingest: boolean;
  once: boolean;
  dryRun: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: 'serve',
    positional: [],
    flags: {},
    open: true,
    ingest: true,
    once: false,
    dryRun: false,
  };
  const rest = [...argv];
  const first = rest[0];
  if (first && !first.startsWith('-')) {
    if (!['serve', 'ingest', 'rebuild', 'prune', 'doctor', 'help'].includes(first)) {
      throw new UsageError(`unknown command ${first}`);
    }
    args.command = first as Args['command'];
    rest.shift();
  }
  const value = (name: string): string => {
    const v = rest.shift();
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${name} needs a value`);
    return v;
  };
  while (rest.length > 0) {
    const a = rest.shift() as string;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      rest.unshift(a.slice(eq + 1));
      rest.unshift(a.slice(0, eq));
      continue;
    }
    switch (a) {
      case '--port': {
        const n = Number(value(a));
        if (!Number.isInteger(n) || n < 1 || n > 65_535)
          throw new UsageError('--port must be 1-65535');
        args.flags.port = n;
        break;
      }
      case '--db':
        args.flags.db = value(a);
        break;
      case '--config':
        args.flags.configPath = value(a);
        break;
      case '--no-open':
        args.open = false;
        break;
      case '--no-ingest':
        args.ingest = false;
        break;
      case '--once':
        args.once = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '-h':
      case '--help':
        args.command = 'help';
        break;
      default:
        if (a.startsWith('-')) throw new UsageError(`unknown flag ${a}`);
        args.positional.push(a);
    }
  }
  return args;
}

/** The built web UI next to this package in the repository (apps/web/dist). */
function webDir(): string | undefined {
  const dir = fileURLToPath(new URL('../../web/dist', import.meta.url));
  return existsSync(dir) ? dir : undefined;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true })
      .on('error', () => {})
      .unref();
  } catch {
    // no browser available: the URL is printed anyway
  }
}

const out = (s: string) => process.stdout.write(`${s}\n`);
const err = (s: string) => process.stderr.write(`${s}\n`);

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === 'help') {
    out(USAGE);
    return 0;
  }
  const config = loadConfig(args.flags);
  switch (args.command) {
    case 'serve': {
      const dir = webDir();
      const server = await startServer({
        config,
        ...(dir ? { webDir: dir } : {}),
        noIngest: !args.ingest,
        log: err,
      });
      out(`agent-observer: ${server.url}`);
      if (!dir) err('web UI not built; run `pnpm build` (the API is available)');
      if (args.open) openBrowser(server.url);
      const stop = async () => {
        err('stopping…');
        await server.close();
        process.exit(0);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      return -1;
    }
    case 'ingest': {
      if (!args.once)
        throw new UsageError('ingest needs --once (continuous ingest runs inside `serve`)');
      const r = await runIngestOnce(config);
      out(`${r.files} files, ${r.sessions} sessions in ${r.ms} ms: ${JSON.stringify(r.outcomes)}`);
      for (const e of r.errors) err(`error: ${e}`);
      return r.errors.length > 0 ? 1 : 0;
    }
    case 'rebuild': {
      const r = await runRebuild(config, args.positional[0]);
      out(
        `rebuilt ${r.outcomes.rebuilt ?? 0} session(s), skipped ${r.outcomes.skipped ?? 0} in ${r.ms} ms`,
      );
      for (const e of r.errors) err(`error: ${e}`);
      return r.errors.length > 0 ? 1 : 0;
    }
    case 'prune': {
      // Retention (design.md §5.6): only derived / archived data, never source files.
      const r = await runPrune(config, { dryRun: args.dryRun });
      out(formatPruneReport(r));
      return 0;
    }
    case 'doctor': {
      const checks = await runDoctor(config);
      for (const c of checks) out(`${c.status.padEnd(4)}  ${c.name}: ${c.detail}`);
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    }
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    if (e instanceof UsageError) {
      err(`agent-observer: ${e.message}\n${USAGE}`);
      process.exitCode = 2;
    } else if (e instanceof ConfigError) {
      err(`agent-observer: ${e.message}`);
      process.exitCode = 2;
    } else {
      err(`agent-observer: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  },
);
