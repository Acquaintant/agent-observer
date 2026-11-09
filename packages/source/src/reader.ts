import type { RawRecord } from '@agent-observer/model';
import { openSourceFile, type SourceOpenOptions } from './open';

export interface ReadOptions {
  fileId: number;
  /** Byte offset to start at; must be the start of a line. */
  offset: number;
  /** 0-based line number of the line at `offset`. */
  line: number;
  /** Stop before this offset (default: end of file). */
  end?: number;
  /** Read size per syscall; 1–4 MiB (design.md §5.4). Default 1 MiB. */
  chunkSize?: number;
  /** The file was imported: its path must still be its own real path (`open.ts`). */
  exact?: boolean | undefined;
}

/** A run of complete lines read from a file. */
export interface LineChunk {
  records: RawRecord[];
  /** Offset of the first line, and the offset right after the last complete line. */
  startOffset: number;
  endOffset: number;
  startLine: number;
  /** Line number after the last line of the chunk. */
  endLine: number;
  /** The original bytes of [startOffset, endOffset). */
  bytes: Uint8Array;
}

const NL = 0x0a;
const decoder = new TextDecoder('utf-8');

/** Parses one line; never throws (architecture.md §7). */
export function parseLine(
  bytes: Uint8Array,
  fileId: number,
  line: number,
  offset: number,
): RawRecord {
  let len = bytes.length;
  // Tolerate CRLF: the RawRef length excludes the line terminator; nextOffset includes it.
  if (len > 0 && bytes[len - 1] === 0x0d) len--;
  const nextOffset = offset + bytes.length + 1;
  const text = decoder.decode(bytes.subarray(0, len));
  try {
    return { fileId, line, offset, len, nextOffset, json: JSON.parse(text) };
  } catch (e) {
    return {
      fileId,
      line,
      offset,
      len,
      nextOffset,
      json: undefined,
      parseError: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Reads complete lines from `offset` to the end of the file (design.md §5.4 step 2). A trailing
 * partial line (still being written) is left for the next read; the buffer grows as needed, so
 * single lines of several MB are fine. Empty lines are skipped but counted.
 */
export async function* readLines(path: string, opts: ReadOptions): AsyncGenerator<LineChunk> {
  const chunkSize = opts.chunkSize ?? 1024 * 1024;
  const f = await openSourceFile(path, opts);
  if (!f) throw new Error(`${path}: not a regular file any more`);
  const fh = f.fh;
  try {
    let pos = opts.offset;
    let line = opts.line;
    let carry: Uint8Array = new Uint8Array(0);
    const limit = opts.end ?? Number.POSITIVE_INFINITY;
    while (pos < limit) {
      const want = Math.min(chunkSize, limit - pos);
      const buf = new Uint8Array(want);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead === 0) break;
      const data =
        carry.length > 0 ? concat(carry, buf.subarray(0, bytesRead)) : buf.subarray(0, bytesRead);
      const dataStart = pos - carry.length;
      pos += bytesRead;
      const lastNl = data.lastIndexOf(NL);
      if (lastNl < 0) {
        carry = data.slice();
        continue;
      }
      const complete = data.subarray(0, lastNl + 1);
      carry = data.slice(lastNl + 1);
      const chunk = chunkOf(complete, dataStart, line, opts.fileId);
      line = chunk.endLine;
      yield chunk;
    }
  } finally {
    await fh.close();
  }
}

/** Parses complete lines (ending in `\n`) that start at `offset` / `line`. */
export function chunkOf(
  complete: Uint8Array,
  offset: number,
  line: number,
  fileId: number,
): LineChunk {
  const records: RawRecord[] = [];
  const startLine = line;
  let start = 0;
  while (start < complete.length) {
    const nl = complete.indexOf(NL, start);
    const end = nl < 0 ? complete.length : nl;
    if (end > start && !(end === start + 1 && complete[start] === 0x0d)) {
      records.push(parseLine(complete.subarray(start, end), fileId, line, offset + start));
    }
    line++;
    start = end + 1;
  }
  return {
    records,
    startOffset: offset,
    endOffset: offset + complete.length,
    startLine,
    endLine: line,
    bytes: complete.slice(),
  };
}

/**
 * Like `readLines`, over bytes already in memory that start at file offset 0 (the raw archive):
 * complete lines from `opts.offset` up to `opts.end` (default: the end of `bytes`).
 */
export function* linesFromBytes(bytes: Uint8Array, opts: ReadOptions): Generator<LineChunk> {
  const chunkSize = opts.chunkSize ?? 1024 * 1024;
  const limit = Math.min(opts.end ?? bytes.length, bytes.length);
  let pos = opts.offset;
  let line = opts.line;
  while (pos < limit) {
    const window = bytes.subarray(pos, Math.min(limit, pos + chunkSize));
    let lastNl = window.lastIndexOf(NL);
    if (lastNl < 0) {
      // A line longer than the chunk: extend to its end.
      const nl = bytes.subarray(0, limit).indexOf(NL, pos + window.length);
      if (nl < 0) return;
      lastNl = nl - pos;
    }
    const chunk = chunkOf(bytes.subarray(pos, pos + lastNl + 1), pos, line, opts.fileId);
    line = chunk.endLine;
    pos = chunk.endOffset;
    yield chunk;
  }
}

export function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Reads `len` bytes at `offset`; returns null when the file is shorter or missing. */
export async function readRange(
  path: string,
  offset: number,
  len: number,
  opts: SourceOpenOptions = {},
): Promise<Uint8Array | null> {
  try {
    const fh = (await openSourceFile(path, opts))?.fh;
    if (!fh) return null;
    try {
      const buf = new Uint8Array(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      return bytesRead === len ? buf : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * True when `[from, to)` contains a line terminator, i.e. at least one complete new line was
 * appended after `from`. Reads in 64 KiB steps and stops at the first `\n`.
 */
export async function hasCompleteLine(
  path: string,
  from: number,
  to: number,
  opts: SourceOpenOptions = {},
): Promise<boolean> {
  try {
    const fh = (await openSourceFile(path, opts))?.fh;
    if (!fh) return false;
    try {
      const buf = new Uint8Array(64 * 1024);
      for (let pos = from; pos < to; ) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, to - pos), pos);
        if (bytesRead <= 0) return false;
        if (buf.subarray(0, bytesRead).includes(0x0a)) return true;
        pos += bytesRead;
      }
      return false;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}
