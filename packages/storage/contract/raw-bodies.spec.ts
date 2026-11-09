/** Raw API bodies (design.md §4.4, §5.3, §5.6): archive rows, shared pieces, links, retention. */
import { createHash } from 'node:crypto';
import type { SessionId } from '@agent-observer/model';
import { expect, it } from 'vitest';
import type { PendingBlob, RawBodyBatch, RawBodyRow } from '../src/batch';
import type { ContractContext } from './context';
import { dump, replay, sessionsOf } from './golden-data';

const enc = new TextEncoder();
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** A body row with its blobs: `system` and `tool` are the same for every request. */
function body(
  sessionId: SessionId,
  n: number,
  messageId: string | undefined,
  at: number,
  over: Partial<RawBodyRow> = {},
): { row: RawBodyRow; blobs: PendingBlob[] } {
  const blobs: PendingBlob[] = [];
  const part = (text: string) => {
    const bytes = enc.encode(text);
    const hash = sha(bytes);
    blobs.push({ hash, bytes, mediaType: 'application/json' });
    return { hash, bytes: bytes.length };
  };
  const response = part(`{"id":"msg","n":${n}}`);
  return {
    blobs,
    row: {
      requestId: `req_${n}`,
      sessionId,
      querySource: 'sdk',
      at,
      ageAt: at,
      indexLine: n,
      status: 'ok',
      attempts: 1,
      params: '{"max_tokens":1}',
      requestBytes: 1000 + n,
      responseBytes: response.bytes,
      responseHash: response.hash,
      parts: [
        { kind: 'system', ...part('{"type":"text","text":"the same system prompt"}') },
        { kind: 'tool', name: 'Bash', ...part('{"name":"Bash"}') },
        { kind: 'message', role: 'user', ...part(`{"role":"user","content":"turn ${n}"}`) },
      ],
      ...(messageId ? { messageId } : {}),
      ...over,
    },
  };
}

function batch(dirId: number, items: { row: RawBodyRow; blobs: PendingBlob[] }[]): RawBodyBatch {
  const seen = new Map<string, PendingBlob>();
  for (const i of items) for (const b of i.blobs) seen.set(b.hash, b);
  return { dirId, bodies: items.map((i) => i.row), blobs: [...seen.values()] };
}

export function rawBodySpecs(ctx: ContractContext): void {
  it('has no raw bodies in an empty store', async () => {
    const q = ctx.storage().query;
    expect(await q.getRawBodyStats()).toMatchObject({
      linked: 0,
      unlinked: 0,
      indexLines: 0,
      lastAt: null,
    });
    const sid = 'claude:00000000-0000-4000-8000-000000000009' as SessionId;
    expect(await q.getRawBody({ sessionId: sid, stepSeq: 0 })).toEqual({
      body: null,
      absent: 'not_captured',
    });
    expect(await q.getRawBodyJson({ sessionId: sid, stepSeq: 0 }, 'request')).toBeNull();
  });

  it('ensureRawBodyDir is idempotent and commitRawBodies moves its checkpoint', async () => {
    const repo = ctx.storage().ingest;
    const a = await repo.ensureRawBodyDir('/contract/raw');
    expect(a).toMatchObject({
      path: '/contract/raw',
      committedOffset: 0,
      committedLine: 0,
      badLines: 0,
    });
    await repo.commitRawBodies({
      dirId: a.dirId,
      bodies: [],
      blobs: [],
      badLines: 2,
      checkpoint: {
        committedOffset: 120,
        committedLine: 3,
        size: 120,
        mtimeMs: 5,
        headHash: 'ab'.repeat(32),
      },
    });
    const b = await repo.ensureRawBodyDir('/contract/raw');
    expect(b).toMatchObject({
      dirId: a.dirId,
      committedOffset: 120,
      committedLine: 3,
      size: 120,
      badLines: 2,
      headHash: 'ab'.repeat(32),
    });
    expect((await ctx.storage().query.getRawBodyStats()).badLines).toBe(2);
  });

  it('links bodies to steps in either order, shares pieces, and survives a session rebuild', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    // Before the session exists: stored, not linked.
    const r0 = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const steps = r0.batches.flatMap((b) => b.steps).filter((s) => s.nativeRequestId);
    const [s1, s2] = steps as [(typeof steps)[0], (typeof steps)[0]];
    const root = s1.sessionId.split('/')[0] as SessionId;
    await repo.rebuildSession(s1.sessionId);
    const early = body(root, 1, s1.nativeRequestId, 1000);
    expect(await repo.commitRawBodies(batch(dir.dirId, [early]))).toEqual({ linked: 0 });
    expect(await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).toMatchObject({
      body: null,
    });
    // The session arrives: the body finds its step. A body that arrives after is linked at once.
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const late = body(root, 2, s2.nativeRequestId, 2000, {
      thread: { type: 'continue', previousMessageId: s1.nativeRequestId as string },
    });
    const stray = body(root, 3, 'msg_of_no_step', 3000);
    expect(await repo.commitRawBodies(batch(dir.dirId, [late, stray]))).toEqual({ linked: 1 });
    const one = await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq });
    expect(one.body).toMatchObject({ requestId: 'req_1', querySource: 'sdk', at: 1000 });
    expect(one.body?.request?.parts.map((p) => [p.kind, p.role ?? p.name ?? null])).toEqual([
      ['system', null],
      ['tool', 'Bash'],
      ['message', 'user'],
    ]);
    expect(one.body?.request?.params).toEqual({ max_tokens: 1 });
    const two = await q.getRawBody({ sessionId: s2.sessionId, stepSeq: s2.seq });
    // The same system block and tool are one blob each, whoever sends them.
    expect(two.body?.request?.parts[0]?.blob.hash).toBe(one.body?.request?.parts[0]?.blob.hash);
    expect(two.body?.request?.parts[2]?.blob.hash).not.toBe(one.body?.request?.parts[2]?.blob.hash);
    // A `continue` request counts the thread before it (its request and the response to it).
    expect(two.body?.exact).toMatchObject({ messages: 3, tools: 1, complete: true });
    expect(await q.getRawBodyJson({ sessionId: s1.sessionId, stepSeq: s1.seq }, 'request')).toEqual(
      {
        messages: [{ role: 'user', content: 'turn 1' }],
        system: [{ type: 'text', text: 'the same system prompt' }],
        tools: [{ name: 'Bash' }],
        max_tokens: 1,
      },
    );
    expect(
      await q.getRawBodyJson({ sessionId: s1.sessionId, stepSeq: s1.seq }, 'response'),
    ).toEqual({ id: 'msg', n: 1 });
    expect(await q.getRawBodyStats()).toMatchObject({
      linked: 2,
      unlinked: 1,
      expired: 0,
      lastAt: 3000,
    });
    // Committing the same bodies again changes nothing.
    await repo.commitRawBodies(batch(dir.dirId, [early, late, stray]));
    expect(await q.getRawBodyStats()).toMatchObject({ linked: 2, unlinked: 1 });
    // A rebuild drops the session's rows: the bodies stay and are linked when the steps return.
    await repo.rebuildSession(s1.sessionId);
    expect((await q.getRawBodyStats()).linked).toBeLessThan(2);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    expect(await q.getRawBodyStats()).toMatchObject({ linked: 2, unlinked: 1 });
    expect(await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).toEqual(one);
  });

  it('prune drops the content of bodies past their age and sweeps their blobs; a dry run counts', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const s1 = r.batches.flatMap((b) => b.steps).find((s) => s.nativeRequestId);
    if (!s1) throw new Error('no step');
    const root = s1.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const now = 100 * 86_400_000;
    const prompt = enc.encode('summarise the conversation');
    const old = body(root, 1, s1.nativeRequestId, now - 40 * 86_400_000, {
      promptHash: sha(prompt),
      promptBytes: prompt.length,
    });
    old.blobs.push({ hash: sha(prompt), bytes: prompt, mediaType: 'text/plain' });
    const young = body(root, 2, 'msg_young', now - 86_400_000);
    await repo.commitRawBodies(batch(dir.dirId, [old, young]));
    const policy = { pruneAfterDays: 100_000, maxDbBytes: 2 ** 40, rawBodiesMaxAgeDays: 30, now };
    const dry = await repo.prune({ ...policy, dryRun: true });
    // The dry run says what would go, the blobs included (its own message and response).
    expect(dry).toMatchObject({ rawBodiesExpired: 1, blobsRemoved: 2 });
    expect(
      (await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).body?.request,
    ).toBeDefined();
    const run = await repo.prune(policy);
    expect(run).toMatchObject({ rawBodiesExpired: 1, prunedSessions: [] });
    // Its own message and response went; the shared system block and tool are still referenced.
    expect(run.blobsRemoved).toBe(2);
    const after = await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq });
    expect(after.absent).toBe('expired');
    expect(after.body?.request).toBeUndefined();
    expect(after.body?.response).toBeUndefined();
    expect(after.body?.prompt).toMatchObject({
      bytes: prompt.length,
      preview: 'summarise the conversation',
    });
    expect(await q.getRawBodyStats()).toMatchObject({ expired: 1, unlinked: 1 });
    // An expired body is not brought back by committing it again as expired, nor resurrected.
    await repo.commitRawBodies(
      batch(dir.dirId, [{ row: { ...old.row, status: 'expired' }, blobs: [] }]),
    );
    expect((await repo.prune(policy)).rawBodiesExpired).toBe(0);
    // Without the setting bodies are not aged out.
    expect(
      (await repo.prune({ pruneAfterDays: 100_000, maxDbBytes: 2 ** 40, now: now * 2 }))
        .rawBodiesExpired,
    ).toBe(0);
  });

  it('makes the compaction prompt searchable while its body is linked, and nothing else', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const k = r.batches.flatMap((b) => b.compactions).find((c) => c.at !== null);
    const at = k?.at;
    if (!k || at === null || at === undefined) throw new Error('no compaction');
    const root = k.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const prompt = enc.encode('Write the zyxwvut summary for owner@example.test now');
    const call = body(root, 1, 'msg_compact', at - 50, {
      querySource: 'compact',
      promptHash: sha(prompt),
      promptBytes: prompt.length,
    });
    call.blobs.push({ hash: sha(prompt), bytes: prompt, mediaType: 'text/plain' });
    expect(await repo.commitRawBodies(batch(dir.dirId, [call]))).toEqual({ linked: 1 });
    const find = (text: string, filter: object = {}) =>
      q.searchSessions(text, filter, { limit: 20 });
    const hits = await find('zyxwvut summary');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sessionId: k.sessionId,
      kind: 'compaction_prompt',
      ref: k.seq,
    });
    expect(typeof hits[0]?.turnSeq).toBe('number');
    expect(await find('zyxwvut', { kind: 'compaction_prompt' })).toHaveLength(1);
    expect(await find('zyxwvut', { kind: 'block' })).toHaveLength(0);
    expect(await find('zyxwvut', { sessionId: root })).toHaveLength(1);
    // The pieces of the request and the response are not indexed.
    expect(await find('the same system prompt')).toHaveLength(0);
    // Account values are masked in the doc like anywhere else.
    expect(
      await find('owner@example.test', { privateValues: ['owner@example.test'] }),
    ).toHaveLength(0);
    expect(
      (await find('zyxwvut', { privateValues: ['owner@example.test'] }))[0]?.snippet,
    ).not.toContain('owner@example.test');
    // Committed again: still one doc. Past its age the content goes; the prompt stays findable.
    await repo.commitRawBodies(batch(dir.dirId, [call]));
    expect(await find('zyxwvut')).toHaveLength(1);
    const policy = { pruneAfterDays: 100_000, maxDbBytes: 2 ** 40, rawBodiesMaxAgeDays: 1 };
    expect((await repo.prune({ ...policy, now: at + 3 * 86_400_000 })).rawBodiesExpired).toBe(1);
    expect(await find('zyxwvut')).toHaveLength(1);
    // The session's rows go (a rebuild): no compaction to show the hit in. Back with them.
    await repo.rebuildSession(k.sessionId);
    expect(await find('zyxwvut')).toHaveLength(0);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    expect(await find('zyxwvut')).toHaveLength(1);
  });

  it('expireRawBodies drops the content of bodies past their age and nothing else', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const s1 = r.batches.flatMap((b) => b.steps).find((s) => s.nativeRequestId);
    if (!s1) throw new Error('no step');
    const root = s1.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const DAY = 86_400_000;
    const now = 100 * DAY;
    const old = body(root, 1, s1.nativeRequestId, now - 40 * DAY);
    const young = body(root, 2, 'msg_young', now - DAY);
    // A clock that was ahead: the line says "in three days", it was first seen 40 days ago.
    const ahead = body(root, 3, 'msg_ahead', now + 3 * DAY, { ageAt: now - 40 * DAY });
    await repo.commitRawBodies(batch(dir.dirId, [old, young, ahead]));
    const sessions = sessionsOf(r.batches);
    const before = await dump(ctx.storage(), sessions);
    // 0 keeps everything, whatever its age.
    expect(await repo.expireRawBodies({ maxAgeDays: 0, now })).toEqual({
      expired: 0,
      blobsRemoved: 0,
    });
    // A dry run counts (their own messages and responses; the shared pieces stay) and changes nothing.
    const dry = await repo.expireRawBodies({ maxAgeDays: 30, now, dryRun: true });
    expect(dry).toEqual({ expired: 2, blobsRemoved: 4 });
    expect(await q.getRawBodyStats()).toMatchObject({ expired: 0, lastExpiry: null });
    expect(await repo.expireRawBodies({ maxAgeDays: 30, now })).toEqual(dry);
    expect(await q.getRawBodyStats()).toMatchObject({
      linked: 0,
      unlinked: 1,
      expired: 2,
      lastExpiry: { at: now, bodies: 2 },
      // The newest call by when it counts from, not by a timestamp that is still to come.
      lastAt: now - DAY,
    });
    expect((await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).absent).toBe(
      'expired',
    );
    expect(
      await q.getRawBodyJson({ sessionId: s1.sessionId, stepSeq: s1.seq }, 'request'),
    ).toBeNull();
    // No session data was touched.
    expect(await dump(ctx.storage(), sessions)).toEqual(before);
    // Nothing left to drop: nothing happens, and the last expiry is still the one that did.
    expect(await repo.expireRawBodies({ maxAgeDays: 30, now: now + DAY })).toEqual({
      expired: 0,
      blobsRemoved: 0,
    });
    expect((await q.getRawBodyStats()).lastExpiry).toEqual({ at: now, bodies: 2 });
    // What expired stays expired, also when its index line is read again with the files there;
    // and that commit leaves nothing in the blob store that no row references.
    await repo.commitRawBodies(batch(dir.dirId, [old]));
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
    expect((await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).absent).toBe(
      'expired',
    );
    expect(await q.getRawBodyStats()).toMatchObject({ expired: 2, linked: 0 });
    // Asked back (`rebuild --raw-bodies`: the files are still there): stored again, as it was.
    await repo.commitRawBodies({ ...batch(dir.dirId, [old]), restore: true });
    const back = await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq });
    expect(back.absent).toBeUndefined();
    expect(back.body?.request?.parts).toHaveLength(3);
    expect(await q.getRawBodyStats()).toMatchObject({ expired: 1, linked: 1 });
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
  });

  it('puts a request back as its layout says: no pieces, a string system, keys in order, big numbers', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const s1 = r.batches.flatMap((b) => b.steps).find((s) => s.nativeRequestId);
    if (!s1) throw new Error('no step');
    const root = s1.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const target = { sessionId: s1.sessionId, stepSeq: s1.seq };
    // `messages: []`: a request with no piece at all is still a request.
    const empty = body(root, 1, s1.nativeRequestId, 1000, {
      parts: [],
      params: '{"model":"m","metadata":{}}',
      layout: JSON.stringify({ keys: ['model', 'messages', 'metadata'], pieces: ['messages'] }),
    });
    await repo.commitRawBodies(batch(dir.dirId, [empty]));
    expect((await q.getRawBody(target)).body?.request).toMatchObject({ parts: [], bytes: 1001 });
    expect(JSON.stringify(await q.getRawBodyJson(target, 'request'))).toBe(
      '{"model":"m","messages":[],"metadata":{}}',
    );
    // A later call of the same step: `system` as one string, a number JavaScript cannot hold,
    // a marker back where it was among the keys.
    const str = enc.encode('"you are helpful"');
    const msg = enc.encode('{"role":"user","content":[{"type":"text","text":"x"}]}');
    const odd = body(root, 2, s1.nativeRequestId, 2000, {
      parts: [
        { kind: 'system', hash: sha(str), bytes: str.length },
        { kind: 'message', role: 'user', hash: sha(msg), bytes: msg.length },
      ],
      params: '{"big":12345678901234567890,"model":"m"}',
      layout: JSON.stringify({
        keys: ['messages', 'big', 'system', 'model'],
        pieces: ['system', 'messages'],
        systemString: true,
      }),
      cacheMarks: JSON.stringify([
        { part: 1, path: ['content', 0], value: { type: 'ephemeral' }, index: 1 },
      ]),
    });
    odd.blobs.push(
      { hash: sha(str), bytes: str, mediaType: 'application/json' },
      { hash: sha(msg), bytes: msg, mediaType: 'application/json' },
    );
    await repo.commitRawBodies(batch(dir.dirId, [odd]));
    expect(JSON.stringify(await q.getRawBodyJson(target, 'request'))).toBe(
      '{"messages":[{"role":"user","content":[{"type":"text","cache_control":{"type":"ephemeral"},"text":"x"}]}],' +
        '"big":12345678901234567890,"system":"you are helpful","model":"m"}',
    );
    expect(JSON.stringify((await q.getRawBody(target)).body?.request?.params)).toBe(
      '{"big":12345678901234567890,"model":"m"}',
    );
  });

  it('lists the bodies without their content; what is stored is not given up for a poorer look', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-subagent');
    const s1 = r.batches.flatMap((b) => b.steps).find((s) => s.nativeRequestId);
    if (!s1) throw new Error('no step');
    const root = s1.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const bare = (n: number, status: RawBodyRow['status'], over: Partial<RawBodyRow> = {}) => {
      const {
        parts: _p,
        params: _q,
        requestBytes: _b,
        responseBytes: _r,
        responseHash: _h,
        ...row
      } = body(root, n, `msg_${n}`, 1000 * n).row;
      return { row: { ...row, status, filesSig: '-|-', ...over }, blobs: [] };
    };
    const stored = body(root, 1, s1.nativeRequestId, 1000);
    await repo.commitRawBodies(
      batch(dir.dirId, [
        stored,
        bare(2, 'pending'),
        bare(3, 'request_missing'),
        bare(4, 'response_missing'),
      ]),
    );
    const waiting = async () => [
      ...(await repo.listPendingRawBodies(dir.dirId)),
      ...(await repo.listPendingRawBodies(dir.dirId, { which: 'missing' })),
    ];
    // Those waited for by default; the given-up ones page by row id.
    expect((await repo.listPendingRawBodies(dir.dirId)).map((w) => w.requestId)).toEqual(['req_2']);
    const first = await repo.listPendingRawBodies(dir.dirId, { which: 'missing', limit: 1 });
    expect(first.map((w) => w.requestId)).toEqual(['req_3']);
    const rest = await repo.listPendingRawBodies(dir.dirId, {
      which: 'missing',
      afterRowId: first[0]?.rowId ?? 0,
      limit: 5,
    });
    expect(rest.map((w) => w.requestId)).toEqual(['req_4']);
    expect(await repo.rawBodyStatuses(dir.dirId, ['req_1', 'req_3', 'req_none'])).toEqual(
      new Map([
        ['req_1', 'ok'],
        ['req_3', 'request_missing'],
      ]),
    );
    expect(
      (await waiting()).map((w) => [w.requestId, w.status, w.ageAt, w.filesSig, w.attempts]),
    ).toEqual([
      ['req_2', 'pending', 2000, '-|-', 1],
      ['req_3', 'request_missing', 3000, '-|-', 1],
      ['req_4', 'response_missing', 4000, '-|-', 1],
    ]);
    expect(await q.getRawBodyStats()).toMatchObject({ linked: 1, pending: 1, missing: 2 });
    // The index is read again after the directory was cleaned: the stored body stays.
    await repo.commitRawBodies(
      batch(dir.dirId, [bare(1, 'request_missing', { messageId: s1.nativeRequestId as string })]),
    );
    expect(
      (await q.getRawBody({ sessionId: s1.sessionId, stepSeq: s1.seq })).body?.request,
    ).toBeDefined();
    expect((await waiting()).map((w) => w.requestId)).toEqual(['req_2', 'req_3', 'req_4']);
    // A file came: the body is stored and leaves the list; what was looked at is remembered.
    const came = body(root, 3, 'msg_3', 3000, { attempts: 2, filesSig: '10:5|20:5' });
    await repo.commitRawBodies(
      batch(dir.dirId, [came, bare(4, 'response_missing', { attempts: 2, filesSig: '10:7|-' })]),
    );
    expect((await waiting()).map((w) => [w.requestId, w.filesSig, w.attempts])).toEqual([
      ['req_2', '-|-', 1],
      ['req_4', '10:7|-', 2],
    ]);
    // A line without a timestamp keeps the time it was first seen, however often it is read;
    // a call counts from the earliest time known for it.
    await repo.commitRawBodies(
      batch(dir.dirId, [bare(5, 'pending', { at: 5000, ageAt: 5000, atMissing: true })]),
    );
    await repo.commitRawBodies(
      batch(dir.dirId, [bare(5, 'pending', { at: 9000, ageAt: 9000, atMissing: true })]),
    );
    expect((await waiting()).find((w) => w.requestId === 'req_5')).toMatchObject({
      at: 5000,
      ageAt: 5000,
    });
  });

  it('pairs compaction calls by time: the last one at or before the boundary, a little after only when there is none', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const k = r.batches.flatMap((b) => b.compactions).find((c) => c.at !== null);
    const at = k?.at;
    if (!k || at === null || at === undefined) throw new Error('no compaction');
    const root = k.sessionId.split('/')[0] as SessionId;
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const compact = (n: number, t: number) =>
      body(root, n, `msg_c${n}`, t, { querySource: 'compact' });
    const linked = async () =>
      (await q.getRawBody({ sessionId: k.sessionId, compactionSeq: k.seq })).body?.requestId;
    // Only a body written after the boundary: within the slack it is taken, later it is not.
    await repo.commitRawBodies(batch(dir.dirId, [compact(1, at + 6000)]));
    expect(await linked()).toBeUndefined();
    await repo.commitRawBodies(batch(dir.dirId, [compact(2, at + 3000)]));
    expect(await linked()).toBe('req_2');
    // The calls made before the boundary arrive: they are its calls (a compaction can make
    // more than one), whatever follows the boundary.
    await repo.commitRawBodies(batch(dir.dirId, [compact(3, at - 60_000), compact(4, at - 66)]));
    expect(await linked()).toBe('req_4');
    expect(await q.getRawBodyStats()).toMatchObject({ linked: 2, unlinked: 2 });
    const detail = await q.getCompaction(`${k.sessionId}#k${k.seq}` as never);
    expect(detail.rawCalls?.map((c) => [c.requestId, c.summaryCall])).toEqual([
      ['req_3', false],
      ['req_4', true],
    ]);
    // The same after the session's rows were rebuilt.
    await repo.rebuildSession(k.sessionId);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    expect(await linked()).toBe('req_4');
  });

  it('a compaction with two calls: the one whose text the summary holds is the summary call', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const k = r.batches.flatMap((b) => b.compactions).find((c) => c.at !== null);
    const at = k?.at;
    if (!k || at === null || at === undefined) throw new Error('no compaction');
    const root = k.sessionId.split('/')[0] as SessionId;
    const id = `${k.sessionId}#k${k.seq}` as never;
    const summary = (await q.getCompaction(id)).summary?.content.text ?? '';
    expect(summary.length).toBeGreaterThan(300);
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    /** A compact call with its own prompt and a response carrying `text`. */
    const call = (n: number, t: number, text: string, promptText: string) => {
      const res = enc.encode(JSON.stringify({ id: `msg_${n}`, content: [{ type: 'text', text }] }));
      const prompt = enc.encode(promptText);
      const b = body(root, n, `msg_c${n}`, t, {
        querySource: 'compact',
        responseHash: sha(res),
        responseBytes: res.length,
        promptHash: sha(prompt),
        promptBytes: prompt.length,
      });
      b.blobs.push(
        { hash: sha(res), bytes: res, mediaType: 'application/json' },
        { hash: sha(prompt), bytes: prompt, mediaType: 'text/plain' },
      );
      return b;
    };
    // The real call first, then one that returned a single character (as seen with haiku):
    // the last call before the boundary is not the one.
    const real = call(1, at - 9000, summary.slice(40, 240).trim(), 'Summarise qqrealqq now');
    const tiny = call(2, at - 66, summary.slice(40, 41), 'Summarise qqtinyqq now');
    expect(await repo.commitRawBodies(batch(dir.dirId, [real, tiny]))).toEqual({ linked: 2 });
    const d = await q.getCompaction(id);
    expect(d.rawBody).toMatchObject({ requestId: 'req_1', summaryCall: true });
    expect(d.rawBody?.prompt?.preview).toBe('Summarise qqrealqq now');
    expect(d.rawCalls?.map((c) => [c.requestId, c.summaryCall])).toEqual([
      ['req_1', true],
      ['req_2', false],
    ]);
    expect(d.compaction.missing).not.toContain('prompt');
    expect(d.compaction.missing).not.toContain('rawOutput');
    const target = { sessionId: k.sessionId, compactionSeq: k.seq };
    expect((await q.getRawBody(target)).body?.requestId).toBe('req_1');
    expect((await q.getRawBody({ ...target, requestId: 'req_2' })).body?.requestId).toBe('req_2');
    expect(await q.getRawBody({ ...target, requestId: 'req_9' })).toMatchObject({ body: null });
    expect(await q.getRawBodyJson({ ...target, requestId: 'req_2' }, 'response')).toMatchObject({
      id: 'msg_2',
    });
    // One prompt doc per compaction: the summary call's.
    const find = (text: string) => q.searchSessions(text, {}, { limit: 5 });
    expect(await find('qqrealqq')).toHaveLength(1);
    expect(await find('qqtinyqq')).toHaveLength(0);
    // In the other order of arrival, and with a response that is longer but is not what the
    // summary holds: the same call.
    const other = call(3, at - 4000, 'x'.repeat(1000), 'Summarise qqotherqq now');
    await repo.commitRawBodies(batch(dir.dirId, [other]));
    expect((await q.getCompaction(id)).rawCalls?.map((c) => [c.requestId, c.summaryCall])).toEqual([
      ['req_1', true],
      ['req_3', false],
      ['req_2', false],
    ]);
    // It stays decided when the responses are gone (past their age) and the rows are rebuilt.
    await repo.expireRawBodies({ maxAgeDays: 1, now: at + 3 * 86_400_000 });
    await repo.rebuildSession(k.sessionId);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const late = await q.getCompaction(id);
    expect(late.rawBody).toMatchObject({
      requestId: 'req_1',
      summaryCall: true,
      absent: 'expired',
    });
    expect(late.rawBody?.prompt?.preview).toBe('Summarise qqrealqq now');
    expect(late.rawCalls?.map((c) => c.absent)).toEqual(['expired', 'expired', 'expired']);
    expect(await find('qqrealqq')).toHaveLength(1);
  });

  it('a summary call whose content expired stays the summary call when another response comes late', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const k = r.batches.flatMap((b) => b.compactions).find((c) => c.at !== null);
    const at = k?.at;
    if (!k || at === null || at === undefined) throw new Error('no compaction');
    const root = k.sessionId.split('/')[0] as SessionId;
    const id = `${k.sessionId}#k${k.seq}` as never;
    const summary = (await q.getCompaction(id)).summary?.content.text ?? '';
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const DAY = 86_400_000;
    const withResponse = (n: number, t: number, text: string, over: Partial<RawBodyRow> = {}) => {
      const res = enc.encode(JSON.stringify({ id: `msg_${n}`, content: [{ type: 'text', text }] }));
      const b = body(root, n, `msg_c${n}`, t, {
        querySource: 'compact',
        responseHash: sha(res),
        responseBytes: res.length,
        ...over,
      });
      b.blobs.push({ hash: sha(res), bytes: res, mediaType: 'application/json' });
      return b;
    };
    const calls = async () =>
      (await q.getCompaction(id)).rawCalls?.map((c) => [c.requestId, c.summaryCall, c.absent]);
    // Two calls. The first gave the summary; the second's response is not there yet. The first
    // counts from long ago (its line was first seen then), the second from now.
    const first = withResponse(1, at - 9000, summary.slice(40, 240).trim(), {
      ageAt: at - 40 * DAY,
    });
    const second = withResponse(2, at - 66, 'x');
    const { responseHash: _h, responseBytes: _b, ...waiting } = second.row;
    await repo.commitRawBodies(
      batch(dir.dirId, [
        first,
        { row: { ...waiting, status: 'response_missing' }, blobs: second.blobs },
      ]),
    );
    // (The response it does not have yet was offered with the batch and is not stored.)
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
    expect(await calls()).toEqual([
      ['req_1', true, undefined],
      ['req_2', false, 'file_removed'],
    ]);
    // The first one's content passes its age.
    expect(await repo.expireRawBodies({ maxAgeDays: 30, now: at + DAY })).toMatchObject({
      expired: 1,
    });
    // The second one's response comes after all, and it is longer than anything readable:
    // it cannot be measured against a response that is gone, so the choice stays.
    await repo.commitRawBodies(batch(dir.dirId, [withResponse(2, at - 66, 'y'.repeat(5000))]));
    expect(await calls()).toEqual([
      ['req_1', true, 'expired'],
      ['req_2', false, undefined],
    ]);
    expect((await q.getCompaction(id)).rawBody?.requestId).toBe('req_1');
    // Also after the links were rebuilt, and when a third call turns up.
    await repo.rebuildSession(k.sessionId);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    await repo.commitRawBodies(batch(dir.dirId, [withResponse(3, at - 500, 'z'.repeat(9000))]));
    expect(await calls()).toEqual([
      ['req_1', true, 'expired'],
      ['req_3', false, undefined],
      ['req_2', false, undefined],
    ]);
    // (While the chosen call can still be read, a late response does compete and may win:
    // the order tests of the server suite.)
  });

  it('a pruned session takes its raw bodies with it', async () => {
    const repo = ctx.storage().ingest;
    const q = ctx.storage().query;
    const r = await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    const k = r.batches.flatMap((b) => b.compactions).find((c) => c.at !== null);
    const step = r.batches.flatMap((b) => b.steps).find((s) => s.nativeRequestId);
    const at = k?.at;
    if (!k || !step || at === null || at === undefined) throw new Error('no compaction');
    const root = k.sessionId.split('/')[0] as SessionId;
    const far = at + 5000 * 86_400_000;
    const policy = { pruneAfterDays: 1, maxDbBytes: 2 ** 40, now: far };
    const without = await repo.prune({ ...policy, dryRun: true });
    const dir = await repo.ensureRawBodyDir('/contract/raw');
    const prompt = enc.encode('Write the zyxwvut summary now');
    const call = body(root, 1, 'msg_compact', at - 50, {
      querySource: 'compact',
      promptHash: sha(prompt),
      promptBytes: prompt.length,
    });
    call.blobs.push({ hash: sha(prompt), bytes: prompt, mediaType: 'text/plain' });
    const own = body(root, 2, step.nativeRequestId, at - 5000);
    const stray = body(root, 3, 'msg_of_no_step', at - 4000);
    await repo.commitRawBodies(batch(dir.dirId, [call, own, stray]));
    expect(await q.getRawBodyStats()).toMatchObject({ linked: 2, unlinked: 1, pruned: 0 });
    expect(await q.searchSessions('zyxwvut', {}, { limit: 5 })).toHaveLength(1);
    // The estimate of what pruning the tree frees counts the bodies' blobs (so a prune for
    // size sees them): system, tool, three messages, three responses, the prompt.
    const dry = await repo.prune({ ...policy, dryRun: true });
    expect(dry.blobsRemoved - without.blobsRemoved).toBe(9);
    const run = await repo.prune(policy);
    expect(run.prunedSessions).toContain(k.sessionId);
    expect(run.blobsRemoved).toBe(dry.blobsRemoved);
    // Their content went with the session's, the prompt and its search doc too; the rows say so.
    expect(await q.getRawBodyStats()).toMatchObject({
      linked: 0,
      unlinked: 0,
      pruned: 3,
      storedBytes: 0,
    });
    expect(await q.getRawBody({ sessionId: step.sessionId, stepSeq: step.seq })).toEqual({
      body: null,
      absent: 'pruned',
    });
    expect(await q.getRawBody({ sessionId: k.sessionId, compactionSeq: k.seq })).toEqual({
      body: null,
      absent: 'pruned',
    });
    expect(await q.searchSessions('zyxwvut', {}, { limit: 5 })).toHaveLength(0);
    // Reading the index again does not bring them back, nor leave their content in the blob
    // store; neither does asking back what expired (they did not expire: their session went).
    await repo.commitRawBodies(batch(dir.dirId, [call, own, stray]));
    expect(await q.getRawBodyStats()).toMatchObject({ pruned: 3, linked: 0, storedBytes: 0 });
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
    await repo.commitRawBodies({ ...batch(dir.dirId, [call, own, stray]), restore: true });
    expect(await q.getRawBodyStats()).toMatchObject({ pruned: 3, linked: 0, storedBytes: 0 });
    expect(await ctx.storage().blobs.sweepUnreferenced()).toBe(0);
    // The session is imported again later: its steps are back, and they say why they have no
    // body (not "not captured").
    await repo.rebuildSession(k.sessionId);
    await replay(ctx.storage(), ctx.dataDir, 'claude-code-compaction');
    expect(await q.getRawBody({ sessionId: step.sessionId, stepSeq: step.seq })).toEqual({
      body: null,
      absent: 'pruned',
    });
    expect(await q.getRawBody({ sessionId: k.sessionId, compactionSeq: k.seq })).toEqual({
      body: null,
      absent: 'pruned',
    });
    const other = r.batches
      .flatMap((b) => b.steps)
      .find((s) => s.nativeRequestId && s.nativeRequestId !== step.nativeRequestId);
    if (other)
      expect(await q.getRawBody({ sessionId: other.sessionId, stepSeq: other.seq })).toEqual({
        body: null,
        absent: 'not_captured',
      });
    expect(await repo.listPendingRawBodies(dir.dirId, { which: 'restorable' })).toEqual([]);
  });
}
