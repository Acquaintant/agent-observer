import type { AgentKind } from './ids';

/**
 * Pointer to the exact source bytes an entity or event was derived from (design.md §3.1).
 * `offset`/`len` are byte positions in the (decompressed) source file; `line` is 0-based.
 */
export interface RawRef {
  fileId: number;
  line: number;
  offset: number;
  len: number;
}

/**
 * One line of a source file as produced by the source layer. The source layer parses JSON
 * but attaches no meaning to it; adapters interpret `json`.
 */
export interface RawRecord extends RawRef {
  /** Parsed JSON value, or `undefined` when the line is not valid JSON. */
  json: unknown;
  /**
   * Offset of the next line (after this line's `\n` or `\r\n`). `len` excludes the terminator,
   * so `offset + len + 1` is wrong for CRLF files; absent → `offset + len + 1`.
   */
  nextOffset?: number;
  /** Set when the line could not be parsed; adapters skip such lines (architecture.md §7). */
  parseError?: string;
}

export type FileRole = 'main' | 'subagent' | 'subagent_meta';
export type FileCodec = 'none' | 'zstd';

/**
 * Root path of the per-agent *import source* (design.md §5.4 step 8): files brought in with
 * `agent-observer import` / `POST /api/ingest/import` belong to it instead of a configured root.
 * Not a file-system path (no leading slash), so it never collides with a real root.
 */
export function importRootPath(agent: AgentKind): string {
  return `import:${agent}`;
}

/** A session file found by the source layer (input to `Adapter.matches`). */
export interface DiscoveredFile {
  agent: AgentKind;
  path: string;
  /** The configured root this file was found under (`importRootPath()` for an imported file). */
  rootPath: string;
  /**
   * Brought in by an explicit import, from any location: identified by its content instead of
   * its place under a root, never watched, and kept by scans for as long as the path exists.
   */
  imported?: boolean;
  role: FileRole;
  codec: FileCodec;
  /** Session id as it appears in the file name, when it can be read from the name. */
  nativeSessionId?: string;
  /** For Claude subagent files: the `agent-<id>` suffix, without the `agent-` prefix. */
  subagentId?: string;
  /** For Claude subagent files: the parsed sibling `.meta.json`, when present. */
  meta?: unknown;
}

export function rawRefOf(record: RawRef): RawRef {
  return { fileId: record.fileId, line: record.line, offset: record.offset, len: record.len };
}

export function sameRawRef(a: RawRef, b: RawRef): boolean {
  return a.fileId === b.fileId && a.offset === b.offset && a.len === b.len && a.line === b.line;
}
