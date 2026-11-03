/**
 * Golden ingest data (contract/data/*.json): `IngestBatch` sequences produced by the ingest tests
 * from the redacted fixtures and replayed by the storage contract suite (design.md §5.1).
 *
 * Byte payloads (blobs, raw chunks) are encoded as `{"$utf8": "..."}` when they are valid UTF-8
 * and `{"$b64": "..."}` otherwise, so the files stay readable and diffable.
 */
import type { RawRef } from '@agent-observer/model';
import type { FileRegistration, IngestBatch } from './batch';

export const GOLDEN_FORMAT_VERSION = 1;

export interface GoldenRawSample {
  ref: RawRef;
  /** The exact source line (without the trailing newline). */
  text: string;
}

export interface GoldenData {
  format: number;
  /** Fixture directory the data was produced from, relative to the repository root. */
  fixture: string;
  /**
   * Files in registration order. Batches reference them by `fileId` = index + 1; consumers
   * register them with `ensureFile` and remap ids (see `remapFileIds`). Paths are relative to
   * the repository root.
   */
  files: FileRegistration[];
  /** The fixture ingested in one pass. */
  single: IngestBatch[];
  /** The same fixture ingested in several appended chunks (uses `truncateFrom`). */
  chunked: IngestBatch[];
  rawSamples: GoldenRawSample[];
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function encodeBytes(bytes: Uint8Array): unknown {
  try {
    const text = utf8.decode(bytes);
    if (new TextEncoder().encode(text).length === bytes.length) return { $utf8: text };
  } catch {
    // not UTF-8
  }
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return { $b64: btoa(bin) };
}

function decodeBytes(value: { $utf8?: string; $b64?: string }): Uint8Array {
  if (value.$utf8 !== undefined) return new TextEncoder().encode(value.$utf8);
  const bin = atob(value.$b64 ?? '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeGolden(data: GoldenData): string {
  return `${JSON.stringify(
    data,
    (_k, v: unknown) => (v instanceof Uint8Array ? encodeBytes(v) : v),
    1,
  )}\n`;
}

export function decodeGolden(text: string): GoldenData {
  return JSON.parse(text, (_k, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o);
      if (keys.length === 1 && (keys[0] === '$utf8' || keys[0] === '$b64')) {
        return decodeBytes(o as { $utf8?: string; $b64?: string });
      }
    }
    return v;
  }) as GoldenData;
}

/**
 * Returns a deep copy of `value` with every `fileId` (and `raw*.fileId`) replaced through `map`.
 * Used to replay golden batches into a store that assigned different file ids.
 */
export function remapFileIds<T>(value: T, map: ReadonlyMap<number, number>): T {
  const visit = (v: unknown): unknown => {
    if (v instanceof Uint8Array || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(visit);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out[k] = k === 'fileId' && typeof x === 'number' ? (map.get(x) ?? x) : visit(x);
    }
    return out;
  };
  return visit(value) as T;
}
