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

export function isStorageError(err: unknown): err is StorageError {
  return err instanceof StorageError;
}
