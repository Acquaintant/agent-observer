import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { NotFoundError } from '../src/errors';
import type { ContractContext } from './context';
import { replay } from './golden-data';

function pseudoRandom(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export function blobSpecs(ctx: ContractContext, fixtures = true): void {
  it('rejects an unknown blob with NotFoundError', async () => {
    await expect(ctx.storage().blobs.get('0'.repeat(64))).rejects.toBeInstanceOf(NotFoundError);
  });

  it('sweeps nothing in an empty store', async () => {
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
  });

  if (!fixtures) return;

  it('put/get round-trips bytes and media type', async () => {
    const bytes = new TextEncoder().encode('hello, blob store — 你好');
    const ref = await ctx.storage().blobs.put(bytes, 'text/plain');
    expect(ref).toEqual({
      hash: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      mediaType: 'text/plain',
    });
    expect(ref.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await ctx.storage().blobs.get(ref)).toEqual(bytes);
    expect(await ctx.storage().blobs.get(ref.hash)).toEqual(bytes);
  });

  it('put deduplicates identical bytes by sha256 and returns an equal ref', async () => {
    const bytes = pseudoRandom(5000);
    const a = await ctx.storage().blobs.put(bytes, 'application/octet-stream');
    const b = await ctx.storage().blobs.put(bytes.slice(), 'application/octet-stream');
    expect(b).toEqual(a);
    expect(a.hash).toBe(createHash('sha256').update(bytes).digest('hex'));
    // One copy: sweeping removes it exactly once.
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(1);
  });

  it('compresses only when it saves at least 10%, transparently to get()', async () => {
    const text = new TextEncoder().encode('abcdefgh'.repeat(20_000));
    const noise = pseudoRandom(64 * 1024, 11);
    for (const bytes of [text, noise, new Uint8Array(0), new Uint8Array([1, 2, 3])]) {
      const ref = await ctx.storage().blobs.put(bytes, 'application/octet-stream');
      expect(ref.size).toBe(bytes.length);
      expect(await ctx.storage().blobs.get(ref)).toEqual(bytes);
    }
  });

  it('sweepUnreferenced removes blobs no row references and keeps referenced ones', async () => {
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const referenced = r.batches.flatMap((b) => b.blobs);
    expect(referenced.length).toBeGreaterThan(0);
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
    const orphan = await ctx.storage().blobs.put(pseudoRandom(100, 3), 'application/octet-stream');
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(1);
    await expect(ctx.storage().blobs.get(orphan)).rejects.toBeInstanceOf(NotFoundError);
    for (const b of referenced) expect(await ctx.storage().blobs.get(b.hash)).toEqual(b.bytes);
  });
}
