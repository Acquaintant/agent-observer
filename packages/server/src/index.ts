/**
 * @agent-observer/server — Hono HTTP API + SSE on 127.0.0.1; chooses the storage implementation
 * and hosts the ingest worker (architecture.md §3.7).
 *
 * M0: package skeleton only; implemented in M1.
 */

/** Default HTTP port (design.md Q10). */
export const DEFAULT_PORT = 3090;
/** The server only ever listens on loopback (design.md §6). */
export const LISTEN_HOST = '127.0.0.1';
