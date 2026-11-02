import type { Storage } from '../src/storage';

/** Handed to every spec module; `storage()` returns the instance created for the current test. */
export interface ContractContext {
  storage(): Storage;
  /**
   * Absolute path of `contract/data/`: golden `IngestBatch` JSON files the specs commit and then
   * query. Storage must not depend on adapters or ingest (architecture.md §2), so the specs use
   * pre-built batches instead of raw fixtures; see contract/data/README.md.
   */
  dataDir: string;
}
