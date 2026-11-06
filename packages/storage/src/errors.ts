/** Base class for all storage errors. */
export class StorageError extends Error {
  override readonly name: string = 'StorageError';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/**
 * The database was not created by agent-observer, or its schema is newer than this program.
 * The store must refuse to open it and must not modify it (architecture.md §7).
 */
export class SchemaMismatchError extends StorageError {
  override readonly name: string = 'SchemaMismatchError';
  readonly found: number | null;
  readonly supported: number;
  constructor(message: string, found: number | null, supported: number) {
    super(message);
    this.found = found;
    this.supported = supported;
  }
}

/**
 * The derived layer is older than this build and must be reset (design.md §5.4 step 6), but the
 * reset would lose sessions whose sources are gone and that have no complete raw archive (Codex
 * keeps none). `migrate()` refuses instead of losing them silently; `migrate({ resetDerived:
 * 'force' })` (`agent-observer rebuild --reset-derived`) resets anyway.
 */
export class DerivedResetBlockedError extends StorageError {
  override readonly name: string = 'DerivedResetBlockedError';
  readonly sessions: readonly string[];
  constructor(sessions: readonly string[]) {
    super(
      `the derived layer must be rebuilt for this version, which would lose ${sessions.length} session(s) whose source files are gone without a complete raw archive; run \`agent-observer rebuild --reset-derived\` to reset anyway (those sessions are lost), or keep using the previous version`,
    );
    this.sessions = sessions;
  }
}

/** A requested entity (session, turn, blob, header, …) does not exist. */
export class NotFoundError extends StorageError {
  override readonly name: string = 'NotFoundError';
  readonly entity: string;
  readonly key: string;
  constructor(entity: string, key: string) {
    super(`${entity} not found: ${key}`);
    this.entity = entity;
    this.key = key;
  }
}

/**
 * A session cannot be rebuilt because some of its source files are missing: dropping its rows
 * would lose data that cannot be re-imported (rebuilding from raw_chunks comes later; §5.4.6).
 */
export class SourceMissingError extends StorageError {
  override readonly name: string = 'SourceMissingError';
  readonly sessionId: string;
  readonly paths: string[];
  /**
   * Why the raw archive could not stand in (design.md §5.4 step 6): `archive_gap` = a missing
   * file's raw_chunks are empty, have a gap or end early; `no_archive` = nothing to replay.
   */
  readonly reason: 'missing' | 'archive_gap' | 'no_archive';
  constructor(
    sessionId: string,
    paths: string[],
    reason: 'missing' | 'archive_gap' | 'no_archive' = 'missing',
  ) {
    const why =
      reason === 'archive_gap'
        ? `source file(s) are missing and their raw archive has a gap or is incomplete`
        : reason === 'no_archive'
          ? 'no missing source file has a raw archive to replay'
          : 'source file(s) are missing';
    super(
      `session ${sessionId} was not rebuilt: ${paths.length > 0 ? `${paths.length} ` : ''}${why}${paths.length > 0 ? ` (${paths.join(', ')})` : ''}`,
    );
    this.sessionId = sessionId;
    this.paths = paths;
    this.reason = reason;
  }
}

/** The request is malformed (e.g. an invalid list cursor); the API maps it to 400. */
export class InvalidArgumentError extends StorageError {
  override readonly name: string = 'InvalidArgumentError';
}

export function isStorageError(err: unknown): err is StorageError {
  return err instanceof StorageError;
}
