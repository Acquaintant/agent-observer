#!/usr/bin/env node
/**
 * `agent-observer` command (architecture.md §3.9).
 *
 * M0: placeholder; the real commands (serve / ingest --once / rebuild / doctor) land in M1.
 */
import { DEFAULT_PORT } from '@agent-observer/server';

process.stderr.write(
  `agent-observer: not implemented yet (M0 scaffold). The server will listen on 127.0.0.1:${DEFAULT_PORT}.\n`,
);
process.exitCode = 1;
