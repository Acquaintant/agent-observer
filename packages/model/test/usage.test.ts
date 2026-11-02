import { describe, expect, it } from 'vitest';
import {
  addUsage,
  contextTokens,
  EMPTY_USAGE,
  isEmptyUsage,
  mergeUsage,
  normalizeUsage,
  sumUsage,
  totalTokens,
  type Usage,
} from '../src/usage';

const u = (input: number, output: number, cacheRead = 0, cacheWrite = 0, reasoning = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  reasoning,
});

describe('normalizeUsage', () => {
  it('fills missing fields and drops invalid numbers', () => {
    expect(normalizeUsage({ input: 5 })).toEqual(u(5, 0));
    expect(normalizeUsage(undefined)).toEqual(EMPTY_USAGE);
    expect(
      normalizeUsage({ input: -1, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY }),
    ).toEqual(EMPTY_USAGE);
    expect(normalizeUsage({ input: 2.9 })).toEqual(u(2, 0));
  });
});

describe('addUsage / sumUsage', () => {
  it('adds field-wise', () => {
    expect(addUsage(u(1, 2, 3, 4, 5), u(10, 20, 30, 40, 50))).toEqual(u(11, 22, 33, 44, 55));
  });

  it('sums an iterable, skipping holes', () => {
    expect(sumUsage([u(1, 1), null, { output: 2 }, undefined, u(0, 0, 7)])).toEqual(u(1, 3, 7));
    expect(sumUsage([])).toEqual(EMPTY_USAGE);
  });

  it('does not mutate EMPTY_USAGE', () => {
    sumUsage([u(1, 1)]);
    expect(EMPTY_USAGE).toEqual(u(0, 0));
    expect(Object.isFrozen(EMPTY_USAGE)).toBe(true);
  });
});

describe('mergeUsage', () => {
  it('takes the field-wise maximum of two reports of the same request', () => {
    expect(mergeUsage(u(100, 5, 1000, 0), u(100, 250, 1000, 20))).toEqual(u(100, 250, 1000, 20));
  });

  it('is commutative, associative and idempotent', () => {
    const a = u(1, 9, 3);
    const b = u(4, 2, 0, 8);
    const c = u(0, 0, 6, 0, 1);
    expect(mergeUsage(a, b)).toEqual(mergeUsage(b, a));
    expect(mergeUsage(mergeUsage(a, b), c)).toEqual(mergeUsage(a, mergeUsage(b, c)));
    expect(mergeUsage(a, a)).toEqual(a);
  });

  it('treats a partial report as "no information" for missing fields', () => {
    expect(mergeUsage(u(10, 10, 10, 10, 10), { output: 3 })).toEqual(u(10, 10, 10, 10, 10));
  });
});

describe('derived token counts', () => {
  it('computes context tokens as input + cache read + cache write', () => {
    expect(contextTokens(u(3, 100, 2000, 50))).toBe(2053);
  });

  it('computes total tokens including output', () => {
    expect(totalTokens(u(3, 100, 2000, 50, 40))).toBe(2153);
  });

  it('detects empty usage', () => {
    expect(isEmptyUsage({})).toBe(true);
    expect(isEmptyUsage({ reasoning: 1 })).toBe(false);
  });
});
