import {
  type Compaction,
  type ContextItem,
  compactionId,
  PREVIEW_CHARS,
  type SessionId,
  sessionCursor,
  turnId,
} from '@agent-observer/model';
import { expect, it } from 'vitest';
import { emptyBatch } from '../src/batch';
import { InvalidArgumentError, NotFoundError } from '../src/errors';
import type { ContractContext } from './context';
import { replay, sessionsOf } from './golden-data';

const MISSING_SESSION = 'claude:00000000-0000-4000-8000-000000000000' as SessionId;

export function querySpecs(ctx: ContractContext, fixtures = true): void {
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

  if (!fixtures) return;

  // populated from the golden fixture data (M1)
  const replayBoth = async () => {
    const a = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const b = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    return { sub: a, comp: b, ids: [...sessionsOf(a.batches), ...sessionsOf(b.batches)] };
  };

  it('listSessions returns fixture sessions ordered by last event, roots only by default', async () => {
    const { ids } = await replayBoth();
    const roots = await ctx.storage().query.listSessions({}, { limit: 50 });
    expect(roots.length).toBe(2);
    for (const s of roots) {
      expect(s.depth).toBe(0);
      expect(s.parent).toBeUndefined();
      expect(ids).toContain(s.id);
    }
    const times = roots.map((s) => s.lastEventAt ?? 0);
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    const all = await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 50 });
    expect(all.length).toBe(3);
    const child = all.find((s) => s.depth > 0);
    expect(child?.parent?.sessionId).toBe(child?.rootSessionId);
  });

  it('listSessions filters by agent, cwd and status and paginates with a cursor', async () => {
    await replayBoth();
    const q = ctx.storage().query;
    const roots = await q.listSessions({}, { limit: 50 });
    expect(await q.listSessions({ agent: 'claude-code' }, { limit: 50 })).toEqual(roots);
    expect(await q.listSessions({ agent: 'codex' }, { limit: 50 })).toEqual([]);
    const first = roots[0];
    if (!first) throw new Error('no sessions');
    if (first.cwd !== null) {
      const byCwd = await q.listSessions({ cwd: first.cwd }, { limit: 50 });
      expect(byCwd.map((s) => s.id)).toContain(first.id);
      for (const s of byCwd) expect(s.cwd).toBe(first.cwd);
    }
    expect(await q.listSessions({ status: ['pruned'] }, { limit: 50 })).toEqual([]);
    expect(await q.listSessions({ status: [first.status] }, { limit: 50 })).toContainEqual(first);
    const p1 = await q.listSessions({}, { limit: 1 });
    expect(p1).toEqual([first]);
    const p2 = await q.listSessions({}, { limit: 1, cursor: sessionCursor(first) });
    expect(p2).toEqual([roots[1]]);
    const p3 = await q.listSessions({}, { limit: 1, cursor: sessionCursor(roots[1] ?? first) });
    expect(p3).toEqual([]);
  });

  it('searchSessions finds text in content blocks and tool calls (trigram, CJK) (M4)', async () => {
    const { comp, sub } = await replayBoth();
    const q = ctx.storage().query;
    // A searchable inline block and a tool call of the fixture.
    const all = [...comp.batches, ...sub.batches];
    const block = all
      .flatMap((b) => b.contentBlocks)
      .find(
        (b) =>
          b.kind === 'text' &&
          !b.content.blob &&
          (b.content.text ?? '').trim().length >= 24 &&
          b.turnSeq !== undefined,
      );
    if (!block) throw new Error('no inline text block');
    const needle = (block.content.text ?? '').trim().slice(4, 18).trim();
    const hits = await q.searchSessions(needle, {}, { limit: 50 });
    const own = hits.find((h) => h.sessionId === block.sessionId && h.ref === block.seq);
    expect(own, needle).toMatchObject({ kind: 'block', turnSeq: block.turnSeq });
    expect(own?.snippet.toLowerCase()).toContain(needle.toLowerCase().replace(/\s+/g, ' '));
    // Case-insensitive.
    expect(
      (await q.searchSessions(needle.toUpperCase(), {}, { limit: 50 })).some(
        (h) => h.sessionId === block.sessionId && h.ref === block.seq,
      ),
    ).toBe(true);
    // Full text of a large block (stored as a blob, beyond its preview) is searchable.
    const big = all
      .flatMap((b) => b.contentBlocks.map((c) => ({ c, b })))
      .find(
        ({ c }) =>
          c.content.blob &&
          (c.kind === 'text' || c.kind === 'summary') &&
          c.content.byteLen > PREVIEW_CHARS * 4 &&
          c.content.byteLen < 8000,
      );
    if (big?.c.content.blob) {
      const bytes = all
        .flatMap((b) => b.blobs)
        .find((x) => x.hash === big.c.content.blob?.hash)?.bytes;
      const text = new TextDecoder().decode(bytes);
      const deep = text.slice(PREVIEW_CHARS + 200, PREVIEW_CHARS + 214).trim();
      if (deep.length >= 6) {
        const h = await q.searchSessions(deep, {}, { limit: 50 });
        expect(
          h.some((x) => x.sessionId === big.c.sessionId && x.ref === big.c.seq),
          deep,
        ).toBe(true);
        // Short terms (no trigram) read the same bodies: two characters from deep inside the
        // blob find that block too, and every hit of the long term is a hit of its prefix.
        const pair = [...deep].find((_, i, cs) => /\S\S/u.test(`${cs[i]}${cs[i + 1] ?? ' '}`));
        const at = [...deep].indexOf(pair ?? '');
        const two = [...deep].slice(at, at + 2).join('');
        if (two.length === 2 && !/[\s"]/.test(two)) {
          const short = await q.searchSessions(two, {}, { limit: 500 });
          const key = (x: { sessionId: string; kind: string; ref: unknown }) =>
            `${x.sessionId}|${x.kind}|${String(x.ref)}`;
          const shortKeys = new Set(short.map(key));
          if (short.length < 500) {
            for (const x of h) expect(shortKeys.has(key(x)), `${two} ⊇ ${deep}`).toBe(true);
          }
        }
      }
    }
    // Tool calls: by name and input, with their step.
    const call = all.flatMap((b) => b.toolCalls).find((c) => c.name.length >= 3);
    if (!call) throw new Error('no tool call');
    const byName = await q.searchSessions(call.name, { kind: 'tool_call' }, { limit: 500 });
    const hit = byName.find((h) => h.ref === call.nativeCallId);
    expect(hit).toMatchObject({
      kind: 'tool_call',
      sessionId: call.sessionId,
      turnSeq: call.turnSeq,
      stepSeq: call.stepSeq,
    });
    for (const h of byName) expect(h.kind).toBe('tool_call');
    // Filters.
    expect(await q.searchSessions(needle, { agent: 'codex' }, { limit: 50 })).toEqual([]);
    expect(await q.searchSessions(needle, { kind: 'tool_call' }, { limit: 50 })).not.toContainEqual(
      own,
    );
    const inSession = await q.searchSessions(needle, { sessionId: block.sessionId }, { limit: 50 });
    expect(inSession).toContainEqual(own);
    for (const h of inSession) expect(h.sessionId.startsWith(block.sessionId)).toBe(true);
    expect(await q.searchSessions(needle, { from: 0, to: 1 }, { limit: 50 })).toEqual(
      hits.filter((h) => (h.at ?? 0) <= 1),
    );
    // Pagination: cursor pages concatenate to the full list, newest first.
    const full = await q.searchSessions(call.name, {}, { limit: 500 });
    expect(full.length).toBeGreaterThan(1);
    const times = full.map((h) => h.at ?? 0);
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    const paged = [];
    let cursor: string | undefined;
    for (let i = 0; i < full.length + 1; i++) {
      const page = await q.searchSessions(
        call.name,
        {},
        { limit: 2, ...(cursor ? { cursor } : {}) },
      );
      paged.push(...page);
      if (page.length < 2) break;
      cursor = page.at(-1)?.cursor;
    }
    expect(paged).toEqual(full);
    await expect(
      q.searchSessions(call.name, {}, { limit: 5, cursor: 'nope' }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    // Re-writing a block replaces its doc: the old text is gone, the new (CJK) text is found,
    // including two-character terms (shorter than a trigram).
    const fileId = comp.batches[0]?.file.fileId ?? sub.batches[0]?.file.fileId ?? 0;
    const owner = all.find((b) => b.contentBlocks.includes(block))?.file.fileId ?? fileId;
    const text = '关于上下文压缩的说明 contract-needle';
    await ctx.storage().ingest.commitBatch({
      ...emptyBatch({ fileId: owner }),
      contentBlocks: [
        { ...block, content: { text, byteLen: new TextEncoder().encode(text).length } },
      ],
    });
    const mine = (h: { sessionId: string; ref: number | string }) =>
      h.sessionId === block.sessionId && h.ref === block.seq;
    expect((await q.searchSessions(needle, {}, { limit: 500 })).some(mine)).toBe(false);
    for (const term of ['上下文压缩', 'contract-needle', '压缩', '压缩 contract']) {
      expect((await q.searchSessions(term, {}, { limit: 50 })).some(mine), term).toBe(true);
    }
    expect((await q.searchSessions('压缩 absent-term', {}, { limit: 50 })).some(mine)).toBe(false);
    // Truncating the file drops its docs with its rows.
    await ctx.storage().ingest.truncateDerived(owner, 0);
    expect((await q.searchSessions('contract-needle', {}, { limit: 50 })).length).toBe(0);
  });

  it('getSessionTree returns the root session and every subagent with links', async () => {
    const { sub } = await replayBoth();
    const ids = sessionsOf(sub.batches);
    const root = ids.find((id) => !id.includes('/')) as SessionId;
    const tree = await ctx.storage().query.getSessionTree(root);
    expect(tree.map((n) => n.session.id).sort()).toEqual([...ids].sort());
    expect(tree[0]?.session.id).toBe(root);
    const child = tree.find((n) => n.session.id !== root);
    expect(child?.link).toMatchObject({ parentSessionId: root, kind: 'subagent' });
    expect(child?.link?.viaToolCallId).toBeTruthy();
    // The parent's tool call that started the subagent points at it.
    for (const t of await ctx.storage().query.getTurns(root)) {
      const d = await ctx.storage().query.getTurnDetail(turnId(root, t.seq));
      const tc = d.toolCalls.find((c) => c.nativeCallId === child?.link?.viaToolCallId);
      if (tc) expect(tc.subagentSessionId).toBe(child?.session.id);
    }
  });

  it('getTurns returns turns in seq order with prompt previews and counts', async () => {
    const { ids } = await replayBoth();
    const all = await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 50 });
    for (const id of ids) {
      const turns = await ctx.storage().query.getTurns(id);
      expect(turns.map((t) => t.seq)).toEqual(turns.map((_, i) => i));
      const s = all.find((x) => x.id === id);
      expect(turns.reduce((n, t) => n + t.stepCount, 0)).toBe(s?.stats.stepCount);
      expect(turns.reduce((n, t) => n + t.toolCallCount, 0)).toBe(s?.stats.toolCallCount);
      expect(turns.some((t) => (t.promptPreview ?? '').length > 0)).toBe(true);
      for (const t of turns) expect(t.sessionId).toBe(id);
    }
  });

  it('getTurnDetail returns steps, block previews (no blob bodies), tool calls and hooks', async () => {
    const { ids } = await replayBoth();
    let hooks = 0;
    let blobs = 0;
    for (const id of ids) {
      for (const t of await ctx.storage().query.getTurns(id)) {
        const d = await ctx.storage().query.getTurnDetail(turnId(id, t.seq));
        expect(d.turn).toEqual(t);
        expect(d.steps).toHaveLength(t.stepCount);
        expect(d.toolCalls).toHaveLength(t.toolCallCount);
        for (const s of d.steps) expect(s.turnSeq).toBe(t.seq);
        for (const b of d.blocks) {
          if (b.content.blob) {
            blobs++;
            expect((b.content.text ?? '').length).toBeLessThanOrEqual(PREVIEW_CHARS);
            expect(b.content.byteLen).toBe(b.content.blob.size);
          }
        }
        hooks += d.hooks.length;
      }
    }
    expect(hooks).toBeGreaterThan(0);
    expect(blobs).toBeGreaterThan(0);
  });

  it('getContextCurve returns one point per step and every compaction', async () => {
    const { ids, sub, comp } = await replayBoth();
    // Latest snapshot of each compaction: a marker exists once a step followed it.
    const latest = new Map<string, number | undefined>();
    for (const b of [...sub.batches, ...comp.batches]) {
      for (const c of b.compactions) latest.set(`${c.sessionId}#${c.seq}`, c.beforeStepSeq);
    }
    const expectedMarkers = [...latest.values()].filter((v) => v !== undefined).length;
    const all = await ctx.storage().query.listSessions({ rootsOnly: false }, { limit: 50 });
    let markers = 0;
    let listed = 0;
    for (const id of ids) {
      const curve = await ctx.storage().query.getContextCurve(id);
      const points = curve.points;
      expect(points).toHaveLength(all.find((s) => s.id === id)?.stats.stepCount ?? -1);
      expect(points.map((p) => p.stepSeq)).toEqual(points.map((_, i) => i));
      markers += points.reduce((n, p) => n + (p.compactionSeqs?.length ?? 0), 0);
      listed += curve.compactions.length;
      for (const c of curve.compactions) {
        expect(latest.has(`${id}#${c.seq}`)).toBe(true);
        expect(c.beforeStepSeq).toBe(latest.get(`${id}#${c.seq}`));
      }
    }
    const compactions = all.reduce((n, s) => n + s.stats.compactionCount, 0);
    expect(compactions).toBe(latest.size);
    expect(compactions).toBeGreaterThan(0);
    expect(markers).toBe(expectedMarkers);
    // Compactions no step has followed yet are on the curve too.
    expect(listed).toBe(compactions);
  });

  /** Latest snapshot of every context item / compaction in the committed batches. */
  const latestRows = (batches: { contextItems: ContextItem[]; compactions: Compaction[] }[]) => {
    const items = new Map<number, ContextItem>();
    const comps = new Map<number, Compaction>();
    for (const b of batches) {
      for (const i of b.contextItems) items.set(i.seq, i);
      for (const c of b.compactions) comps.set(c.seq, c);
    }
    return { items: [...items.values()].sort((a, b) => a.seq - b.seq), comps };
  };

  it('getCompaction returns trigger, tokens, shadowed range, kept refs and missing fields', async () => {
    const full = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction-full');
    const [id] = sessionsOf(full.batches);
    if (!id) throw new Error('no session');
    const { items, comps } = latestRows(full.batches);
    const golden = comps.get(0);
    if (!golden) throw new Error('no compaction');
    const q = ctx.storage().query;
    const d = await q.getCompaction(compactionId(id, 0));
    expect(d.compaction).toEqual(golden);
    expect(d.compaction).toMatchObject({
      trigger: 'auto',
      preTokens: 208861,
      postTokens: 12422,
      epochBefore: 0,
      epochAfter: 1,
    });
    expect(d.compaction.missing).toEqual(expect.arrayContaining(['prompt', 'rawOutput']));
    // Summary block: the compact summary, first item of the new epoch.
    expect(d.summary?.seq).toBe(golden.summaryBlockSeq);
    expect(d.summary?.kind).toBe('summary');
    expect(d.after.items[0]).toMatchObject({ kind: 'summary', blockSeq: golden.summaryBlockSeq });
    // Before = every item of the old epoch, all dropped by this compaction.
    const old = items.filter((i) => i.epoch === 0);
    expect(d.before.items).toEqual(old);
    expect(golden.shadowed).toEqual({
      fromItemSeq: old[0]?.seq,
      toItemSeq: old.at(-1)?.seq,
    });
    // Kept items: carried over verbatim (same blocks), listed in keptRefs, not shadowed.
    expect(d.keptItems.length).toBeGreaterThan(0);
    const keptBlocks = d.keptItems.map((i) => i.blockSeq);
    expect(golden.keptRefs.filter((r) => r.kind === 'block').map((r) => r.ref)).toEqual(keptBlocks);
    expect(d.shadowedItems.length + d.keptItems.length).toBe(d.before.items.length);
    for (const i of d.shadowedItems) expect(keptBlocks).not.toContain(i.blockSeq);
    // Previews for every item; token estimates add up.
    for (const snap of [d.before, d.after]) {
      const seqs = new Set(snap.blocks.map((b) => b.seq));
      for (const i of snap.items)
        if (i.blockSeq !== undefined) expect(seqs.has(i.blockSeq)).toBe(true);
      expect(snap.tokensEst).toBe(
        snap.headerTokensEst + snap.items.reduce((n, i) => n + (i.tokensEst ?? 0), 0),
      );
    }
    expect(d.before.headerTokensEst).toBeGreaterThan(0);
    expect(d.before.stepSeq).toBe(golden.afterStepSeq);
    expect(d.before.reportedTokens).toBeGreaterThan(200_000);
    expect(d.after.tokensEst).toBeLessThan(d.before.tokensEst);
  });

  it('getContextAt returns the items the model saw at a given step', async () => {
    const full = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction-full');
    const [id] = sessionsOf(full.batches);
    if (!id) throw new Error('no session');
    const { items } = latestRows(full.batches);
    const q = ctx.storage().query;
    const curve = await q.getContextCurve(id);
    expect(curve.points.length).toBeGreaterThan(10);
    expect(curve.contextItemCount).toBe(items.length);
    let prev: { epoch: number; seqs: number[] } | undefined;
    for (const p of curve.points) {
      const snap = await q.getContextAt(id, p.stepSeq);
      const want = items.filter(
        (i) =>
          i.epoch === p.epoch &&
          i.addedStepSeq <= p.stepSeq &&
          (i.droppedStepSeq === undefined || i.droppedStepSeq > p.stepSeq),
      );
      expect(snap.items).toEqual(want);
      expect(snap).toMatchObject({ sessionId: id, stepSeq: p.stepSeq, epoch: p.epoch });
      expect(snap.reportedTokens).toBe(p.contextTokens);
      expect(snap.items.length).toBeGreaterThan(0);
      // Within an epoch the context only grows.
      const seqs = snap.items.map((i) => i.seq);
      if (prev && prev.epoch === p.epoch)
        expect(seqs.slice(0, prev.seqs.length)).toEqual(prev.seqs);
      prev = { epoch: p.epoch, seqs };
    }
    await expect(q.getContextAt(id, 99_999)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('getRequestHeader / diffRequestHeaders report added and removed tools', async () => {
    const { sub } = await replayBoth();
    const hashes = [...new Set(sub.batches.flatMap((b) => b.requestHeaders.map((h) => h.hash)))];
    expect(hashes.length).toBeGreaterThan(0);
    const q = ctx.storage().query;
    const headers = await Promise.all(hashes.map((h) => q.getRequestHeader(h)));
    for (const h of headers) {
      const golden = sub.batches.flatMap((b) => b.requestHeaders).find((x) => x.hash === h.hash);
      expect(h).toEqual(golden);
    }
    const a = headers[0];
    const b = headers.at(-1);
    if (!a || !b) throw new Error('no headers');
    const diff = await q.diffRequestHeaders(a.hash, b.hash);
    expect(diff.toolsAdded).toEqual(b.toolNames.filter((n) => !a.toolNames.includes(n)));
    expect(diff.toolsRemoved).toEqual(a.toolNames.filter((n) => !b.toolNames.includes(n)));
    expect(diff.systemChanged).toBe(a.system?.hash !== b.system?.hash);
    const self = await q.diffRequestHeaders(a.hash, a.hash);
    expect(self).toMatchObject({
      toolsAdded: [],
      toolsRemoved: [],
      toolsChanged: [],
      systemChanged: false,
      paramsChanged: [],
    });
  });

  it('getRaw reads from the source file, falling back to raw_chunks', async () => {
    const { sub } = await replayBoth();
    expect(sub.data.rawSamples.length).toBeGreaterThan(0);
    for (const s of sub.data.rawSamples) {
      const ref = { ...s.ref, fileId: sub.fileIds.get(s.ref.fileId) ?? s.ref.fileId };
      expect(await ctx.storage().query.getRaw(ref)).toBe(s.text);
    }
  });

  it('changesSince returns entries after a seq', async () => {
    const { sub } = await replayBoth();
    const all = await ctx.storage().query.changesSince(0);
    if (all === 'resync') throw new Error('unexpected resync');
    expect(all.length).toBeGreaterThan(0);
    const mid = all[Math.floor(all.length / 2)];
    const rest = await ctx.storage().query.changesSince(mid?.seq ?? 0);
    expect(rest).toEqual(all.filter((c) => c.seq > (mid?.seq ?? 0)));
    expect(await ctx.storage().query.changesSince(all.at(-1)?.seq ?? 0)).toEqual([]);
    expect(all.some((c) => c.kind === 'session_upsert')).toBe(true);
    expect(sub.changeSets.length).toBeGreaterThan(0);
  });

  it('changesSince returns "resync" once entries were trimmed (M4)', async () => {
    const { ids } = await replayBoth();
    const q = ctx.storage().query;
    const first = await q.changesSince(0);
    if (first === 'resync') throw new Error('unexpected resync');
    expect(await q.lastChangeSeq()).toBe(first.at(-1)?.seq);
    // Flip liveness until the log has been trimmed (implementations keep a bounded log).
    const roots = (await q.listSessions({}, { limit: 50 })).map((s) => s.id);
    for (let i = 0; i < 100_000; i++) {
      if (i % 1000 === 0 && (await q.changesSince(0)) === 'resync') break;
      await ctx.storage().ingest.setSessionStatus(roots, i % 2 === 0 ? 'live' : 'ended');
    }
    expect(await q.changesSince(0)).toBe('resync');
    const last = await q.lastChangeSeq();
    expect(last).toBeGreaterThan(first.at(-1)?.seq ?? 0);
    // Recent positions still resume.
    expect(await q.changesSince(last)).toEqual([]);
    const tail = await q.changesSince(last - 1);
    expect(tail).toHaveLength(1);
    if (tail !== 'resync') expect(ids).toContain(tail[0]?.sessionId);
  }, 120_000);
}
