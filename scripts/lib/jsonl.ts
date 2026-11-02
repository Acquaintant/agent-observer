import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/** Reads a JSONL file (optionally `.zst`-compressed) into its non-empty lines. */
export function readLines(path: string): string[] {
  let buf = readFileSync(path);
  if (path.endsWith('.zst')) buf = zstdDecompressSync(buf);
  return buf
    .toString('utf8')
    .split('\n')
    .filter((l) => l.length > 0);
}

/**
 * A JSON number whose source text differs from JavaScript's printing of its value (`28.0`,
 * `1.50`, more than 17 significant digits, …). Serialises back to exactly that text, so a
 * round trip through the redactor never changes a number's lexeme.
 */
export class LexNum {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
  toJSON(): unknown {
    return (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(this.source);
  }
}

type SourceReviver = (key: string, value: unknown, context: { source?: string }) => unknown;

const losslessReviver: SourceReviver = (_key, value, context) =>
  typeof value === 'number' && context.source !== undefined && context.source !== String(value)
    ? new LexNum(context.source)
    : value;

/** Parses one JSON line (an object), or null. */
export function parseLine(line: string): Record<string, unknown> | null {
  return parseObject(line, false);
}

/** Like `parseLine`, but numbers whose text would change on re-serialisation become `LexNum`. */
export function parseLineLossless(line: string): Record<string, unknown> | null {
  return parseObject(line, true);
}

function parseObject(line: string, lossless: boolean): Record<string, unknown> | null {
  try {
    const v: unknown = lossless
      ? JSON.parse(line, losslessReviver as unknown as (k: string, v: unknown) => unknown)
      : JSON.parse(line);
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Parses any JSON text losslessly (see `LexNum`); throws on invalid JSON. */
export function parseJsonLossless(text: string): unknown {
  return JSON.parse(text, losslessReviver as unknown as (k: string, v: unknown) => unknown);
}

/** Recursively lists files under `dir` (missing directories yield nothing). */
export function walkFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkFiles(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

export function byteLength(lines: readonly string[]): number {
  return lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
}

export function get(obj: unknown, ...path: string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
