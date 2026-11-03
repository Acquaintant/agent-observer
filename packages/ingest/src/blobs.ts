import { createHash } from 'node:crypto';
import {
  type BlobRef,
  INLINE_TEXT_MAX_BYTES,
  PREVIEW_CHARS,
  type TextOrBlob,
} from '@agent-observer/model';
import type { PendingBlob } from '@agent-observer/storage';

const encoder = new TextEncoder();

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Collects the blobs rows of the current batch reference (deduplicated by hash). */
export class BlobCollector {
  #pending = new Map<string, PendingBlob>();

  /** Always stores the bytes as a blob. */
  blob(bytes: Uint8Array, mediaType: string): BlobRef {
    const hash = sha256Hex(bytes);
    if (!this.#pending.has(hash)) this.#pending.set(hash, { hash, mediaType, bytes });
    return { hash, size: bytes.length, mediaType };
  }

  blobText(text: string, mediaType = 'text/plain'): BlobRef {
    return this.blob(encoder.encode(text), mediaType);
  }

  /** Inline up to 2 KiB, otherwise a 512-character preview plus a blob (design.md §5.3). */
  textOrBlob(text: string, mediaType = 'text/plain'): TextOrBlob {
    const bytes = encoder.encode(text);
    if (bytes.length <= INLINE_TEXT_MAX_BYTES) return { text, byteLen: bytes.length };
    return {
      text: text.slice(0, PREVIEW_CHARS),
      blob: this.blob(bytes, mediaType),
      byteLen: bytes.length,
    };
  }

  drain(): PendingBlob[] {
    const out = [...this.#pending.values()];
    this.#pending.clear();
    return out;
  }
}

/** Decodes base64 (inline image data) without Node's Buffer. */
export function base64Bytes(data: string): Uint8Array {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Rough token estimate (≈ 4 bytes per token) used until a real tokenizer is wired in. */
export function estimateTokens(byteLen: number): number {
  return Math.ceil(byteLen / 4);
}
