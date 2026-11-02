/**
 * @agent-observer/source — session file discovery, incremental reading, `.zst` decompression
 * and rewrite / migration detection (architecture.md §3.2).
 *
 * M0: package skeleton only. Implementation lands in M1 (Claude Code) and M3 (Codex).
 */
export type { DiscoveredFile, FileCodec, FileRole, RawRecord } from '@agent-observer/model';
