/**
 * Minimal in-memory IngestRepository for ingest tests: keeps checkpoints and records every
 * committed batch. It does not model derived rows (that is storage's job and covered by the
 * storage contract suite); it only has to make ingest's checkpoint logic observable.
 */
import type { SessionId, SessionStatus } from '@agent-observer/model';
import type {
  ChangeSet,
  FileCheckpoint,
  FileFilter,
  FileRegistration,
  IngestBatch,
  IngestRepository,
  PruneReport,
  RawBodyBatch,
  RawBodyDir,
  RawBodyExpiry,
  RawBodyPending,
  RawBodyStatus,
  RawChunk,
  SessionRowCounts,
} from '@agent-observer/storage';

const EMPTY: ChangeSet = { sessions: [], changes: [], lastChangeSeq: 0 };

export class MemoryIngestRepo implements IngestRepository {
  readonly files = new Map<string, FileCheckpoint>();
  readonly batches: IngestBatch[] = [];
  readonly rebuilt: SessionId[] = [];
  readonly statuses = new Map<SessionId, SessionStatus>();
  #nextId = 1;

  async getFileCheckpoint(path: string): Promise<FileCheckpoint | null> {
    const f = this.files.get(path);
    return f ? structuredClone(f) : null;
  }

  async listFiles(filter: FileFilter = {}): Promise<FileCheckpoint[]> {
    return [...this.files.values()]
      .filter((f) => !filter.status || filter.status.includes(f.status))
      .filter((f) => filter.imported === undefined || f.imported === filter.imported)
      .map((f) => structuredClone(f));
  }

  async ensureFile(file: FileRegistration): Promise<FileCheckpoint> {
    const existing = this.files.get(file.path);
    if (existing) return structuredClone(existing);
    const cp: FileCheckpoint = {
      fileId: this.#nextId++,
      agent: file.agent,
      rootPath: file.rootPath,
      imported: file.imported === true,
      path: file.path,
      role: file.role,
      nativeSessionId: file.nativeSessionId ?? null,
      codec: file.codec,
      dev: null,
      ino: null,
      size: 0,
      mtimeMs: null,
      ctimeMs: null,
      headHash: null,
      committedOffset: 0,
      committedLine: 0,
      resumeOffset: 0,
      resumeLine: 0,
      tailFp: null,
      adapterVersion: 0,
      status: 'active',
      supersededBy: null,
      missingSince: null,
      lastError: null,
      lastIngestAt: null,
    };
    this.files.set(file.path, cp);
    return structuredClone(cp);
  }

  #byId(fileId: number): FileCheckpoint {
    for (const f of this.files.values()) if (f.fileId === fileId) return f;
    throw new Error(`unknown file ${fileId}`);
  }

  async commitBatch(batch: IngestBatch): Promise<ChangeSet> {
    const f = this.#byId(batch.file.fileId);
    Object.assign(f, structuredClone(batch.file));
    this.batches.push(structuredClone(batch));
    return EMPTY;
  }

  async truncateDerived(): Promise<void> {}

  async resetDerived(): Promise<void> {}

  async derivedResetLoss(): Promise<SessionId[]> {
    return [];
  }

  async readRawArchive(): Promise<Uint8Array | null> {
    return null;
  }

  async rebuildSession(sessionId: SessionId): Promise<void> {
    this.rebuilt.push(sessionId);
    for (const f of this.files.values()) {
      Object.assign(f, {
        size: 0,
        headHash: null,
        tailFp: null,
        committedOffset: 0,
        committedLine: 0,
        resumeOffset: 0,
        resumeLine: 0,
        adapterVersion: 0,
      });
    }
  }

  async markFileMissing(fileId: number): Promise<void> {
    this.#byId(fileId).status = 'missing';
  }

  async setSessionStatus(sessionIds: SessionId[], status: SessionStatus): Promise<ChangeSet> {
    for (const id of sessionIds) this.statuses.set(id, status);
    return EMPTY;
  }

  async markFileReplaced(fileId: number): Promise<void> {
    const f = this.#byId(fileId);
    this.files.delete(f.path);
    f.status = 'missing';
    f.path = `replaced:${fileId}:${f.path}`;
    this.files.set(f.path, f);
  }

  async markFileSuperseded(): Promise<void> {}

  async reopenUnfinalized(): Promise<number> {
    return 0;
  }

  async sessionRowCounts(): Promise<SessionRowCounts | null> {
    return null;
  }

  readonly rawBodies: RawBodyBatch[] = [];
  #rawDir: RawBodyDir | null = null;

  async ensureRawBodyDir(path: string): Promise<RawBodyDir> {
    this.#rawDir ??= {
      dirId: 1,
      path,
      dev: null,
      ino: null,
      size: 0,
      mtimeMs: null,
      headHash: null,
      committedOffset: 0,
      committedLine: 0,
      badLines: 0,
      givenUpDirMtime: null,
      sweepDirMtime: null,
      sweepAfter: 0,
    };
    return structuredClone(this.#rawDir);
  }

  async commitRawBodies(batch: RawBodyBatch): Promise<{ linked: number }> {
    this.rawBodies.push(structuredClone(batch));
    if (this.#rawDir) {
      Object.assign(this.#rawDir, batch.checkpoint ?? {});
      this.#rawDir.badLines += batch.badLines ?? 0;
    }
    return { linked: 0 };
  }

  /** How often the given-up bodies were asked for (a scan should not, while nothing changed). */
  givenUpListings = 0;

  /** The row each request id has now (what a store would hold), in first-seen order. */
  #rawRows(): (RawBodyBatch['bodies'][number] & { rowId: number })[] {
    const rows = new Map<string, RawBodyBatch['bodies'][number] & { rowId: number }>();
    for (const b of this.rawBodies) {
      for (const x of b.bodies) {
        const was = rows.get(x.requestId);
        // As a store does: content that was dropped stays dropped (unless restored), and
        // what is stored is not given up for a poorer look.
        if (was?.status === 'pruned' || (was?.status === 'expired' && !b.restore)) continue;
        if (was?.status === 'ok' && x.status !== 'expired') continue;
        rows.set(x.requestId, { ...x, rowId: was?.rowId ?? rows.size + 1 });
      }
    }
    return [...rows.values()];
  }

  async listPendingRawBodies(
    _dirId?: number,
    opts: {
      which?: 'pending' | 'missing' | 'restorable';
      afterRowId?: number;
      limit?: number;
    } = {},
  ): Promise<RawBodyPending[]> {
    const which = opts.which ?? 'pending';
    if (which === 'missing') this.givenUpListings++;
    const missing = (s: string) => s === 'request_missing' || s === 'response_missing';
    return this.#rawRows()
      .filter((x) =>
        which === 'pending'
          ? x.status === 'pending'
          : which === 'missing'
            ? missing(x.status)
            : missing(x.status) || x.status === 'expired',
      )
      .filter((x) => x.rowId > (opts.afterRowId ?? 0))
      .slice(0, opts.limit ?? Number.POSITIVE_INFINITY);
  }

  async rawBodyStatuses(
    _dirId: number,
    requestIds: readonly string[],
  ): Promise<Map<string, RawBodyStatus>> {
    const want = new Set(requestIds);
    return new Map(
      this.#rawRows()
        .filter((x) => want.has(x.requestId))
        .map((x) => [x.requestId, x.status]),
    );
  }

  readonly expiries: { maxAgeDays: number }[] = [];
  /** What the next `expireRawBodies` reports (then nothing again). */
  nextExpiry: RawBodyExpiry | null = null;
  async expireRawBodies(opts: { maxAgeDays: number }): Promise<RawBodyExpiry> {
    this.expiries.push({ maxAgeDays: opts.maxAgeDays });
    const r = this.nextExpiry ?? { expired: 0, blobsRemoved: 0 };
    this.nextExpiry = null;
    return r;
  }

  async putRawChunk(_chunk: RawChunk): Promise<void> {}

  async prune(): Promise<PruneReport> {
    throw new Error('not supported');
  }

  setExtraPrivateValues(): void {}

  async backfillSearchIndex(): Promise<{ indexed: number; done: boolean }> {
    return { indexed: 0, done: true };
  }
}
