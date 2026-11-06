/**
 * The `agent-observer` commands as a function (architecture.md §3.9), so tests can run them
 * in-process against temp dirs; `main.ts` is the executable wrapper.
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
  agent-observer rebuild [<session-id>] [--reset-derived] [--db <path>] [--config <path>]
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
  resetDerived: boolean;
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
    resetDerived: false,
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
      case '--reset-derived':
        args.resetDerived = true;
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

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /** Home directory for the default config / data paths (tests: a temp dir). */
  home?: string;
}

const stdio: CliIo = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
};

/**
 * Runs one command and returns its exit code; `serve` returns -1 (it keeps running until
 * SIGINT / SIGTERM). Usage and config errors exit 2, other failures 1.
 */
export async function run(argv: string[], io: CliIo = stdio): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`agent-observer: ${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof ConfigError) {
      io.err(`agent-observer: ${e.message}`);
      return 2;
    }
    io.err(`agent-observer: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function dispatch(argv: string[], io: CliIo): Promise<number> {
  const { out, err } = io;
  const args = parseArgs(argv);
  if (args.command === 'help') {
    out(USAGE);
    return 0;
  }
  const config = io.home === undefined ? loadConfig(args.flags) : loadConfig(args.flags, io.home);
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
      const r = await runRebuild(config, args.positional[0], {
        resetDerived: args.resetDerived,
        notice: out,
      });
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
