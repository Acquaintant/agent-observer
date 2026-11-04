/**
 * `.jsonl.zst` support (design.md §5.4): Codex compresses finished rollouts with zstd. Decoding
 * uses node:zlib's built-in zstd (Node ≥ 24), no native binary, and is streamed: memory stays
 * at one read chunk plus the longest line, whatever the file's size (the largest rollouts are
 * 53.8 MB decompressed). Offsets of records read from a `.zst` file are positions in the
 * decompressed stream.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import { FINGERPRINT_BYTES } from './fingerprint';
import { chunkOf, concat, type LineChunk, type ReadOptions } from './reader';

const MAGIC = 0xfd2fb528;
const NL = 0x0a;

/**
 * The decompressed size declared in the first zstd frame header (Frame_Content_Size), or null
 * when the header does not declare it, the file is not zstd, or it is unreadable. Reads ≤ 18
 * bytes. Codex writes single-frame files with the size declared.
 */
export async function zstdContentSize(path: string): Promise<number | null> {
  let buf: Buffer;
  try {
    const fh = await open(path, 'r');
    try {
      buf = Buffer.alloc(18);
      const { bytesRead } = await fh.read(buf, 0, 18, 0);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
  return zstdHeaderSize(buf);
}

/** Frame_Content_Size from the first bytes of a zstd frame (RFC 8878 §3.1.1.1). */
export function zstdHeaderSize(buf: Uint8Array): number | null {
  if (buf.length < 6) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return null;
  const fhd = buf[4] as number;
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const dictFlag = fhd & 3;
  let pos = 5 + (single ? 0 : 1) + ([0, 1, 2, 4][dictFlag] ?? 0);
  const fcsBytes = [single ? 1 : 0, 2, 4, 8][fcsFlag] ?? 0;
  if (fcsBytes === 0 || buf.length < pos + fcsBytes) return null;
  switch (fcsBytes) {
    case 1:
      return buf[pos] as number;
    case 2:
      return view.getUint16(pos, true) + 256;
    case 4:
      return view.getUint32(pos, true);
    default: {
      const lo = view.getUint32(pos, true);
      pos += 4;
      return view.getUint32(pos, true) * 2 ** 32 + lo;
    }
  }
}

/** Decompressed pieces of a `.zst` file, in order. Throws when it is missing or not valid zstd. */
export async function* zstdPieces(path: string): AsyncGenerator<Uint8Array> {
  const src = createReadStream(path);
  const dec = createZstdDecompress({ chunkSize: 256 * 1024 });
  src.on('error', (e) => dec.destroy(e));
  src.pipe(dec);
  try {
    for await (const piece of dec as AsyncIterable<Buffer>) {
      yield new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength);
    }
  } finally {
    src.destroy();
    dec.destroy();
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function lastBytes(prev: Uint8Array, next: Uint8Array, n: number): Uint8Array {
  if (next.length >= n) return next.slice(next.length - n);
  const keep = Math.min(prev.length, n - next.length);
  return concat(prev.subarray(prev.length - keep), next);
}

/**
 * Decodes the whole file (streamed) and returns its decompressed length; throws when it is
 * corrupt, truncated or shorter / longer than its header declares. Used to validate a `.zst`
 * before it replaces another copy of a thread (design.md §5.4 step 5).
 */
export async function zstdValidate(path: string): Promise<number> {
  let n = 0;
  for await (const p of zstdPieces(path)) n += p.length;
  const declared = await zstdContentSize(path);
  if (declared !== null && declared !== n) {
    throw new Error(`zstd: ${n} bytes decoded, header declares ${declared}`);
  }
  return n;
}

/** What `classifyFileChange` needs of a `.zst` checked against a checkpoint at `offset`. */
export interface ZstdProbe {
  /** Decompressed size (the header's, or counted). */
  size: number;
  /** `headHash` / `tailFingerprint` of the decompressed bytes for `offset`. */
  headHash: string | null;
  tailFp: string | null;
  /** A complete line follows `offset`. */
  lineAfter: boolean;
}

/**
 * Streams the prefix `[0, offset)` (and a little past it, up to the next newline) to compare a
 * `.zst` with a checkpoint, without holding the file in memory.
 */
export async function zstdProbe(path: string, offset: number): Promise<ZstdProbe> {
  const declared = await zstdContentSize(path);
  const headLen = Math.min(offset, FINGERPRINT_BYTES);
  let head: Uint8Array = new Uint8Array(0);
  let roll: Uint8Array = new Uint8Array(0);
  let tailFp: string | null = null;
  let lineAfter = false;
  let pos = 0;
  for await (const piece of zstdPieces(path)) {
    const end = pos + piece.length;
    if (head.length < headLen) head = concat(head, piece.subarray(0, headLen - head.length));
    if (pos < offset) {
      const upto = piece.subarray(0, Math.min(piece.length, offset - pos));
      roll = lastBytes(roll, upto, FINGERPRINT_BYTES);
      if (end >= offset) tailFp = offset > 0 ? sha256(roll) : null;
    }
    if (end > offset && piece.subarray(Math.max(0, offset - pos)).includes(NL)) lineAfter = true;
    pos = end;
    if (lineAfter && declared !== null && pos >= offset) break;
  }
  return {
    size: declared ?? pos,
    headHash: headLen === 0 || head.length < headLen ? null : sha256(head),
    tailFp: pos < offset ? null : tailFp,
    lineAfter,
  };
}

/**
 * Streams the complete lines of a `.zst` file like `readLines` (from `opts.offset`, a line
 * start, up to `opts.end`), and remembers the head hash and the tail fingerprints at the chunk
 * boundaries it yields, so checkpoints can be written without re-reading. One decompression
 * pass per `lines()` call.
 */
export class ZstdLines {
  readonly #path: string;
  #head: Uint8Array = new Uint8Array(0);
  readonly #tails = new Map<number, string | null>();

  constructor(path: string) {
    this.#path = path;
  }

  /** `headHash` for a checkpoint at `end`: only valid after a pass started. */
  headHash(end: number): string | null {
    const n = Math.min(end, FINGERPRINT_BYTES);
    if (n === 0 || this.#head.length < n) return null;
    return sha256(this.#head.subarray(0, n));
  }

  /** `tailFingerprint` at `end`: the start offset or a chunk end of a pass. */
  tailFp(end: number): string | null {
    return this.#tails.get(end) ?? null;
  }

  async *lines(opts: ReadOptions): AsyncGenerator<LineChunk> {
    const chunkSize = opts.chunkSize ?? 1024 * 1024;
    const limit = opts.end ?? Number.POSITIVE_INFINITY;
    let pos = 0;
    let roll: Uint8Array = new Uint8Array(0);
    // Pieces since the last complete line, joined once per chunk (not per piece).
    let parts: Uint8Array[] = [];
    let partsLen = 0;
    let need = chunkSize;
    let carryStart = opts.offset;
    let line = opts.line;
    const mark = (at: number, before: Uint8Array) => {
      this.#tails.set(at, at > 0 ? sha256(before) : null);
    };
    const join = (): Uint8Array => {
      if (parts.length === 1) return parts[0] as Uint8Array;
      const out = new Uint8Array(partsLen);
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    /** Emits the complete lines gathered so far; keeps the partial last line. */
    const cut = (): LineChunk | null => {
      const data = join();
      const lastNl = data.lastIndexOf(NL);
      if (lastNl < 0) {
        parts = [data];
        // A line longer than the chunk: wait for twice as much before looking again.
        need = partsLen * 2;
        return null;
      }
      const complete = data.subarray(0, lastNl + 1);
      const chunk = chunkOf(complete, carryStart, line, opts.fileId);
      roll = lastBytes(roll, complete, FINGERPRINT_BYTES);
      mark(chunk.endOffset, roll);
      line = chunk.endLine;
      carryStart = chunk.endOffset;
      const rest = data.slice(lastNl + 1);
      parts = rest.length > 0 ? [rest] : [];
      partsLen = rest.length;
      need = chunkSize;
      return chunk;
    };
    if (opts.offset === 0) mark(0, roll);
    for await (const piece of zstdPieces(this.#path)) {
      const end = pos + piece.length;
      if (this.#head.length < FINGERPRINT_BYTES) {
        this.#head = concat(this.#head, piece.subarray(0, FINGERPRINT_BYTES - this.#head.length));
      }
      if (end <= opts.offset) {
        roll = lastBytes(roll, piece, FINGERPRINT_BYTES);
        pos = end;
        // The start offset falls exactly on a piece boundary: fingerprint it here (the next
        // piece starts at the offset and never takes the `pos < offset` branch).
        if (end === opts.offset && opts.offset > 0) mark(opts.offset, roll);
        continue;
      }
      let data = piece;
      if (pos < opts.offset) {
        roll = lastBytes(roll, piece.subarray(0, opts.offset - pos), FINGERPRINT_BYTES);
        mark(opts.offset, roll);
        data = piece.subarray(opts.offset - pos);
      }
      pos = end;
      if (carryStart + partsLen + data.length > limit) {
        data = data.subarray(0, Math.max(0, limit - (carryStart + partsLen)));
      }
      if (data.length > 0) {
        // zlib reuses nothing, but the piece may be a view: copy to own the bytes.
        parts.push(data.slice());
        partsLen += data.length;
      }
      const stop = carryStart + partsLen >= limit;
      if (partsLen < need && !stop) continue;
      const chunk = cut();
      if (chunk) yield chunk;
      if (stop) return;
    }
    // Started exactly at the end of the data: the start offset still needs its fingerprint.
    if (pos <= opts.offset && !this.#tails.has(opts.offset)) mark(opts.offset, roll);
    if (partsLen > 0) {
      const chunk = cut();
      if (chunk) yield chunk;
    }
  }
}

/**
 * Decompresses a whole `.zst` file into memory. Only for small files and tests; ingest streams
 * (`ZstdLines`). Null when the file is missing; throws when it is not valid zstd.
 */
export async function readZstd(path: string): Promise<Uint8Array | null> {
  try {
    await open(path, 'r').then((f) => f.close());
  } catch {
    return null;
  }
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const p of zstdPieces(path)) {
    parts.push(p.slice());
    n += p.length;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
