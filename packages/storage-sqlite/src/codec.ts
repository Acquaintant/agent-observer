/** Byte helpers: hex ↔ BLOB, sha256 and zstd (only when it saves ≥ 10 %, design.md §5.3). */
import { createHash } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export const CODEC_NONE = 0;
export const CODEC_ZSTD = 1;

export function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

export function bytesToHex(bytes: Uint8Array | null | undefined): string | null {
  return bytes ? Buffer.from(bytes).toString('hex') : null;
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

/** Compresses when that saves at least 10 %; small payloads are stored as-is. */
export function encode(bytes: Uint8Array): { codec: number; data: Uint8Array } {
  if (bytes.length >= 64) {
    const z = zstdCompressSync(bytes);
    if (z.length <= bytes.length * 0.9) return { codec: CODEC_ZSTD, data: new Uint8Array(z) };
  }
  return { codec: CODEC_NONE, data: bytes };
}

export function decode(codec: number, data: Uint8Array): Uint8Array {
  if (codec === CODEC_ZSTD) return new Uint8Array(zstdDecompressSync(data));
  if (codec === CODEC_NONE) return new Uint8Array(data);
  throw new Error(`unknown codec ${codec}`);
}
