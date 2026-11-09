/**
 * Storage contract test suite (design.md §5.1, architecture.md §3.4).
 *
 * Every Storage implementation registers the same tests by calling, from its own test file:
 *
 *   runStorageContract('sqlite', () => createSqliteStorage({ path: ':memory:' }));
 *
 * Each test gets a fresh, migrated store and closes it afterwards. Specs that replay golden
 * fixture data only run with `fixtures` (the default); the empty-store invariants run against
 * any implementation, including test doubles that cannot store anything.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe } from 'vitest';
import type { Storage, StorageFactory } from '../src/storage';
import { blobSpecs } from './blobs.spec';
import { codexSpecs } from './codex.spec';
import type { ContractContext } from './context';
import { ingestSpecs } from './ingest.spec';
import { lifecycleSpecs } from './lifecycle.spec';
import { querySpecs } from './query.spec';
import { rawBodySpecs } from './raw-bodies.spec';

export type { ContractContext } from './context';

export interface StorageContractOptions {
  /** Override the golden-batch directory (defaults to this package's `contract/data/`). */
  dataDir?: string;
  /**
   * Run the specs that replay golden fixture data (default true). Only test doubles that cannot
   * store anything (the harness self-test) turn this off; real implementations must not.
   */
  fixtures?: boolean;
}

/**
 * `packages/storage/contract/data/`; resolves the same from `contract/run-contract.ts` and from
 * the built `dist/contract.mjs`.
 */
export const DEFAULT_CONTRACT_DATA_DIR: string = fileURLToPath(
  new URL('../contract/data/', import.meta.url),
);

export function runStorageContract(
  name: string,
  makeStorage: StorageFactory,
  options: StorageContractOptions = {},
): void {
  describe(`storage contract: ${name}`, () => {
    let current: Storage | undefined;

    beforeEach(async () => {
      current = await makeStorage();
      await current.migrate();
    });

    afterEach(async () => {
      const s = current;
      current = undefined;
      await s?.close();
    });

    const ctx: ContractContext = {
      storage() {
        if (!current) throw new Error('storage() called outside of a test');
        return current;
      },
      dataDir: options.dataDir ?? DEFAULT_CONTRACT_DATA_DIR,
    };

    const fixtures = options.fixtures ?? true;
    describe('lifecycle', () => lifecycleSpecs(ctx, fixtures));
    describe('ingest', () => ingestSpecs(ctx, fixtures));
    describe('query', () => querySpecs(ctx, fixtures));
    describe('blobs', () => blobSpecs(ctx, fixtures));
    // Codex specs all replay golden data; the empty test double has none to run.
    if (fixtures) describe('codex', () => codexSpecs(ctx));
    if (fixtures) describe('raw bodies', () => rawBodySpecs(ctx));
  });
}
export { dump, replay, sessionsOf } from './golden-data';
