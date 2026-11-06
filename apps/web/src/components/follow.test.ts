import { describe, expect, it } from 'vitest';
import { FOLLOW_KEY, readFollow, scrolledAwayUp, writeFollow } from './follow';

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

describe('follow latest', () => {
  it('defaults to on and persists the choice', () => {
    const s = memory();
    expect(readFollow(s)).toBe(true);
    writeFollow(false, s);
    expect(s.getItem(FOLLOW_KEY)).toBe('0');
    expect(readFollow(s)).toBe(false);
    writeFollow(true, s);
    expect(readFollow(s)).toBe(true);
  });

  it('survives storage that throws', () => {
    const bad = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readFollow(bad)).toBe(true);
    expect(() => writeFollow(false, bad)).not.toThrow();
    expect(readFollow(undefined)).toBe(true);
  });

  it('only a scroll up away from the end turns it off', () => {
    expect(scrolledAwayUp(900, { top: 600, height: 2000, client: 500 })).toBe(true);
    expect(scrolledAwayUp(600, { top: 900, height: 2000, client: 500 })).toBe(false); // down
    expect(scrolledAwayUp(1500, { top: 1480, height: 2000, client: 500 })).toBe(false); // near end
    expect(scrolledAwayUp(900, { top: 900, height: 2000, client: 500 })).toBe(false);
  });
});
