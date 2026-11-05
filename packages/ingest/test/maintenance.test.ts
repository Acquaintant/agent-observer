import { describe, expect, it } from 'vitest';
import { Maintenance } from '../src/retention';

describe('Maintenance', () => {
  it('retries a failed backfill slice with backoff instead of giving up', async () => {
    let calls = 0;
    const errors: string[] = [];
    const progress: { indexed: number; done: boolean }[] = [];
    const m = new Maintenance({
      enqueue: (fn) => fn(),
      prune: () => Promise.reject(new Error('unused')),
      backfill: async () => {
        calls++;
        if (calls === 1) throw new Error('database is locked');
        return calls < 3 ? { indexed: 10, done: false } : { indexed: 0, done: true };
      },
      onBackfill: (p) => progress.push(p),
      onError: (e) => errors.push(e),
    });
    m.start();
    const end = Date.now() + 5000;
    while (!progress.some((p) => p.done) && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await m.stop();
    expect(errors).toEqual(['search backfill: database is locked']);
    expect(progress.at(-1)).toEqual({ indexed: 10, done: true });
  });

  it('stop() does not wait out a backoff', async () => {
    const m = new Maintenance({
      enqueue: (fn) => fn(),
      prune: () => Promise.reject(new Error('unused')),
      backfill: () => Promise.reject(new Error('broken')),
      onError: () => {},
    });
    m.start();
    await new Promise((r) => setTimeout(r, 20));
    const t = Date.now();
    await m.stop();
    expect(Date.now() - t).toBeLessThan(200);
  });
});
