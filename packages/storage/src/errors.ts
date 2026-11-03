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
  constructor(sessionId: string, paths: string[]) {
    super(
      `session ${sessionId} was not rebuilt: ${paths.length} source file(s) are missing (${paths.join(', ')})`,
    );
    this.sessionId = sessionId;
    this.paths = paths;
  }
}

/** The request is malformed (e.g. an invalid list cursor); the API maps it to 400. */
export class InvalidArgumentError extends StorageError {
  override readonly name: string = 'InvalidArgumentError';
}

export function isStorageError(err: unknown): err is StorageError {
  return err instanceof StorageError;
}
