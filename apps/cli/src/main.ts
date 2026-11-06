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
import { run } from './cli';

run(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`agent-observer: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
