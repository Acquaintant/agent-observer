/**
 * Test double for the contract harness: a store that is permanently empty. Reads behave as on
 * a freshly migrated database; writes are not supported. It exists only to prove that
 * `runStorageContract` is importable and runnable before a real implementation exists (M1).
 */
import { NotFoundError, RESYNC, type Storage, StorageError } from '../src/index';

const unsupported = async (): Promise<never> => {
  throw new StorageError('empty test storage is read-only');
};

export function createEmptyStorage(): Storage {
  let closed = false;
  const guard = <T>(value: T): Promise<T> =>
    closed ? Promise.reject(new StorageError('closed')) : Promise.resolve(value);
  return {
    ingest: {
      getFileCheckpoint: () => guard(null),
      listFiles: () => guard([]),
      ensureFile: unsupported,
      commitBatch: unsupported,
      truncateDerived: unsupported,
      rebuildSession: unsupported,
      resetDerived: unsupported,
      derivedResetLoss: () => guard([]),
      readRawArchive: () => guard(null),
      markFileMissing: unsupported,
      markFileReplaced: unsupported,
      ensureRawBodyDir: unsupported,
      commitRawBodies: unsupported,
      expireRawBodies: unsupported,
      rawBodyStatuses: unsupported,
      listPendingRawBodies: unsupported,
      setSessionStatus: unsupported,
      markFileSuperseded: unsupported,
      reopenUnfinalized: unsupported,
      sessionRowCounts: unsupported,
      putRawChunk: unsupported,
      prune: unsupported,
      backfillSearchIndex: () => guard({ indexed: 0, done: true }),
      setExtraPrivateValues: () => {},
    },
    query: {
      listSessions: () => guard([]),
      searchSessions: () => guard([]),
      getSessionTree: () => guard([]),
      getTurns: () => guard([]),
      getTurnDetail: async (id) => Promise.reject(new NotFoundError('turn', id)),
      getContextCurve: async (id) => Promise.reject(new NotFoundError('session', id)),
      getCompaction: async (id) => Promise.reject(new NotFoundError('compaction', id)),
      getContextAt: async (sid, seq) => Promise.reject(new NotFoundError('step', `${sid}#s${seq}`)),
      getRequestHeader: async (h) => Promise.reject(new NotFoundError('request header', h)),
      diffRequestHeaders: async (a) => Promise.reject(new NotFoundError('request header', a)),
      getRaw: () => guard(null),
      getRawBody: () => guard({ body: null, absent: 'not_captured' as const }),
      getRawBodyJson: () => guard(null),
      getRawBodyStats: unsupported,
      changesSince: (seq) => guard(seq < 0 ? RESYNC : []),
      lastChangeSeq: () => guard(0),
      privateValues: () => guard([]),
    },
    blobs: {
      put: unsupported,
      get: async (ref) =>
        Promise.reject(new NotFoundError('blob', typeof ref === 'string' ? ref : ref.hash)),
      sweepUnreferenced: () => guard(0),
    },
    migrate: () => guard(undefined),
    close: async () => {
      closed = true;
    },
  };
}
