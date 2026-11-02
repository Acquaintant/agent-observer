import { compactionId, type SessionId, turnId } from '@agent-observer/model';
import { expect, it } from 'vitest';
import { NotFoundError } from '../src/errors';
import type { ContractContext } from './context';

const MISSING_SESSION = 'claude:00000000-0000-4000-8000-000000000000' as SessionId;

export function querySpecs(ctx: ContractContext): void {
  it('lists no sessions in an empty store', async () => {
    expect(await ctx.storage().query.listSessions({}, { limit: 50 })).toEqual([]);
  });

  it('finds nothing in an empty store', async () => {
    expect(await ctx.storage().query.searchSessions('anything', {}, { limit: 50 })).toEqual([]);
  });

  it('returns no turns for an unknown session', async () => {
    expect(await ctx.storage().query.getTurns(MISSING_SESSION)).toEqual([]);
  });

  it('rejects unknown turns, compactions and request headers with NotFoundError', async () => {
    const q = ctx.storage().query;
    await expect(q.getTurnDetail(turnId(MISSING_SESSION, 0))).rejects.toBeInstanceOf(NotFoundError);
    await expect(q.getCompaction(compactionId(MISSING_SESSION, 0))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(q.getRequestHeader('0'.repeat(64))).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns null for raw records it cannot locate', async () => {
    expect(
      await ctx.storage().query.getRaw({ fileId: 999_999, line: 0, offset: 0, len: 1 }),
    ).toBeNull();
  });

  it('has an empty change log', async () => {
    expect(await ctx.storage().query.changesSince(0)).toEqual([]);
  });

  // populated from fixtures (M1+)
  it.todo('listSessions returns fixture sessions ordered by last event, roots only by default');
  it.todo('listSessions filters by agent, cwd and status and paginates with a cursor');
  it.todo('searchSessions finds text in content blocks and tool calls (trigram, CJK)');
  it.todo('getSessionTree returns the root session and every subagent with links');
  it.todo('getTurns returns turns in seq order with prompt previews and counts');
  it.todo('getTurnDetail returns steps, block previews (no blob bodies), tool calls and hooks');
  it.todo('getContextCurve returns one point per step with compaction markers');
  it.todo('getCompaction returns trigger, tokens, shadowed range, kept refs and missing fields');
  it.todo('getContextAt returns the items the model saw at a given step');
  it.todo('getRequestHeader / diffRequestHeaders report added and removed tools');
  it.todo('getRaw reads from the source file, falling back to raw_chunks');
  it.todo('changesSince returns entries after a seq and "resync" once they were trimmed');
}
