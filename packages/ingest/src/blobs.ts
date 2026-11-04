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

/**
 * Fallback token estimate of an image whose dimensions cannot be read (≈ a full-size image under
 * the vision limits below).
 */
export const IMAGE_TOKENS_EST = 1600;

/**
 * Vision limits (Anthropic model-migration docs): up to Opus 4.6 / Sonnet 4.6 images are scaled to
 * fit 1568 px on the long edge and ~1.15 megapixels (≈ 1600 tokens at most); Opus 4.7+, Sonnet 5+
 * and Fable / Mythos accept 2576 px / 3.75 megapixels, up to 4784 tokens per image.
 */
const VISION_STANDARD = { edge: 1568, pixels: 1_150_000, tokens: 1600 };
const VISION_HIGH_RES = { edge: 2576, pixels: 3_750_000, tokens: 4784 };

/** True for models with high-resolution vision (see `VISION_HIGH_RES`); false when unknown. */
export function visionHighRes(model: string | null | undefined): boolean {
  const m = /claude-(opus|sonnet|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model ?? '');
  if (!m) return false;
  const major = Number(m[2]);
  const minor = m[3] !== undefined ? Number(m[3]) : 0;
  if (m[1] === 'fable' || m[1] === 'mythos') return true;
  if (m[1] === 'sonnet') return major >= 5;
  return major > 4 || (major === 4 && minor >= 7);
}

/** Width and height from a PNG, GIF, WebP or JPEG header; null when not recognised. */
export function imageDims(b: Uint8Array): { w: number; h: number } | null {
  const u16be = (i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
  const u16le = (i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
  const u24le = (i: number) => u16le(i) | ((b[i + 2] ?? 0) << 16);
  const u32be = (i: number) => u16be(i) * 65536 + u16be(i + 2);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { w, h } : null);
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === 'PNG') return ok(u32be(16), u32be(20));
  if (b.length >= 10 && ascii(0, 3) === 'GIF') return ok(u16le(6), u16le(8));
  if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4);
    if (chunk === 'VP8X') return ok(u24le(24) + 1, u24le(27) + 1);
    if (chunk === 'VP8 ') return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
    if (chunk === 'VP8L') {
      const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
      return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1] ?? 0;
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) {
        i += m === 0xff ? 1 : 2;
        continue;
      }
      // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return ok(u16be(i + 7), u16be(i + 5));
      i += 2 + u16be(i + 2);
    }
  }
  return null;
}

/**
 * Estimated tokens an image costs in a request: (w × h) / 750 after scaling to the vision limits;
 * `IMAGE_TOKENS_EST` when the dimensions cannot be read.
 */
export function imageTokensEst(bytes: Uint8Array | undefined, model?: string | null): number {
  const d = bytes ? imageDims(bytes) : null;
  if (!d) return IMAGE_TOKENS_EST;
  const cap = visionHighRes(model) ? VISION_HIGH_RES : VISION_STANDARD;
  const scale = Math.min(1, cap.edge / Math.max(d.w, d.h), Math.sqrt(cap.pixels / (d.w * d.h)));
  return Math.max(1, Math.min(cap.tokens, Math.ceil((d.w * scale * (d.h * scale)) / 750)));
}

/** Token estimate of a content block: images by their pixel size, everything else by bytes. */
export function blockTokensEst(
  kind: string,
  byteLen: number,
  bytes?: Uint8Array,
  model?: string | null,
): number {
  return kind === 'image' ? imageTokensEst(bytes, model) : estimateTokens(byteLen);
}
