import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { parseRoute, searchHref, sessionHref } from '../router';
import { applyChange, POLL_MS, pollInterval } from './live';

describe('live updates', () => {
  it('invalidates only the queries of the changed sessions', () => {
    const c = new QueryClient();
    const A = 'claude:a';
    c.setQueryData(['turns', A], []);
    c.setQueryData(['turns', 'claude:b'], []);
    c.setQueryData(['curve', A], {});
    c.setQueryData(
      ['tree', 'claude:root'],
      [{ session: { id: 'claude:root' } }, { session: { id: A } }],
    );
    c.setQueryData(['tree', 'claude:other'], [{ session: { id: 'claude:other' } }]);
    c.setQueryData(['turn', `${A}#t1`], { turn: { status: 'completed' } });
    c.setQueryData(['turn', `${A}#t2`], { turn: { status: 'completed' } });
    c.setQueryData(['turn', `${A}#t3`], { turn: { status: 'open' } });
    c.setQueryData(['turn', 'claude:ab#t1'], { turn: { status: 'open' } });
    applyChange(c, {
      seq: 9,
      sessions: [{ id: A as never, revision: 3, kinds: ['turn'], turns: [1] }],
    });
    const stale = (k: unknown[]) => c.getQueryState(k)?.isInvalidated;
    expect(stale(['turns', A])).toBe(true);
    expect(stale(['turns', 'claude:b'])).toBe(false);
    expect(stale(['curve', A])).toBe(true);
    expect(stale(['tree', 'claude:root'])).toBe(true);
    expect(stale(['tree', 'claude:other'])).toBe(false);
    expect(stale(['turn', `${A}#t1`])).toBe(true);
    expect(stale(['turn', `${A}#t2`])).toBe(false);
    expect(stale(['turn', `${A}#t3`])).toBe(true);
    expect(stale(['turn', 'claude:ab#t1'])).toBe(false);
    // Not connected (no EventSource here): queries poll.
    expect(pollInterval()).toBe(POLL_MS);
  });

  it('routes search and jump targets', () => {
    expect(parseRoute(searchHref('foo bar', { kind: 'block' }))).toEqual({
      page: 'search',
      q: 'foo bar',
      kind: 'block',
    });
    const id = 'codex:019a-x';
    expect(parseRoute(sessionHref(id, { turn: 2, step: 5 }))).toEqual({
      page: 'session',
      sessionId: id,
      jump: { turn: 2, step: 5 },
    });
    expect(parseRoute(sessionHref(id, { turn: 0, call: 'toolu_1' }))).toEqual({
      page: 'session',
      sessionId: id,
      jump: { turn: 0, call: 'toolu_1' },
    });
    expect(parseRoute(sessionHref(id))).toEqual({ page: 'session', sessionId: id });
    expect(parseRoute('#/session/%E0%A4%A')).toEqual({ page: 'list' });
    expect(parseRoute('')).toEqual({ page: 'list' });
  });
});
