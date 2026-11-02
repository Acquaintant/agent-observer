import type { BlobRef } from '@agent-observer/model';

export type { BlobRef } from '@agent-observer/model';

/**
 * Content-addressed store for large payloads (design.md §5.1). v1 keeps blobs in the database;
 * the interface allows swapping in an object store later.
 */
export interface BlobStore {
  /**
   * Stores bytes, deduplicated by sha256 of the uncompressed content. Implementations may
   * compress (zstd, only when it saves ≥ 10 %). Storing the same bytes twice returns an equal
   * ref and does not create a second copy.
   */
  put(bytes: Uint8Array, mediaType: string): Promise<BlobRef>;
  /** Returns the original bytes. Throws `NotFoundError` when the blob does not exist. */
  get(ref: BlobRef | string): Promise<Uint8Array>;
  /** Deletes blobs no row references any more; returns how many were removed. */
  sweepUnreferenced(): Promise<number>;
}
