import { expect, it } from 'vitest';
import { NotFoundError } from '../src/errors';
import type { ContractContext } from './context';

export function blobSpecs(ctx: ContractContext): void {
  it('rejects an unknown blob with NotFoundError', async () => {
    await expect(ctx.storage().blobs.get('0'.repeat(64))).rejects.toBeInstanceOf(NotFoundError);
  });

  it('sweeps nothing in an empty store', async () => {
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
  });

  it.todo('put/get round-trips bytes and media type');
  it.todo('put deduplicates identical bytes by sha256 and returns an equal ref');
  it.todo('compresses only when it saves at least 10%, transparently to get()');
  it.todo('sweepUnreferenced removes blobs no row references and keeps referenced ones');
}
