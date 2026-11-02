import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETENTION_POLICY,
  emptyBatch,
  isStorageError,
  NoopRedactor,
  NotFoundError,
  noopRedactor,
  SchemaMismatchError,
  StorageError,
} from '../src/index';

describe('NoopRedactor', () => {
  it('passes text through unchanged', () => {
    const text = 'sk-ant-api03-secret gho_abc and ordinary text';
    expect(new NoopRedactor().redact(text)).toBe(text);
    expect(noopRedactor.redact('')).toBe('');
  });
});

describe('errors', () => {
  it('forms a hierarchy under StorageError', () => {
    const mismatch = new SchemaMismatchError('newer schema', 9, 3);
    const missing = new NotFoundError('turn', 'x#t1');
    for (const e of [mismatch, missing]) {
      expect(e).toBeInstanceOf(StorageError);
      expect(e).toBeInstanceOf(Error);
      expect(isStorageError(e)).toBe(true);
    }
    expect(mismatch.name).toBe('SchemaMismatchError');
    expect(mismatch.found).toBe(9);
    expect(missing.message).toBe('turn not found: x#t1');
    expect(isStorageError(new Error('x'))).toBe(false);
  });
});

describe('defaults', () => {
  it('matches the documented retention defaults', () => {
    expect(DEFAULT_RETENTION_POLICY).toEqual({ pruneAfterDays: 180, maxDbBytes: 2147483648 });
  });

  it('creates an empty batch for a file', () => {
    const b = emptyBatch({ fileId: 1 });
    expect(b.file.fileId).toBe(1);
    expect(b.turns).toEqual([]);
  });
});
