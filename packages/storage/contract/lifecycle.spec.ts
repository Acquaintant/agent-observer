import { expect, it } from 'vitest';
import type { ContractContext } from './context';

export function lifecycleSpecs(ctx: ContractContext, _fixtures = true): void {
  it('migrate() is idempotent', async () => {
    await ctx.storage().migrate();
    await ctx.storage().migrate();
  });

  it('exposes all three repositories', () => {
    const s = ctx.storage();
    expect(s.ingest).toBeDefined();
    expect(s.query).toBeDefined();
    expect(s.blobs).toBeDefined();
  });

  it.todo('refuses to open a database created by another application (SchemaMismatchError)');
  it.todo('refuses to open a database whose schema is newer than supported, without modifying it');
  it.todo('keeps the archive layer when the derived layer is dropped and rebuilt');
}
