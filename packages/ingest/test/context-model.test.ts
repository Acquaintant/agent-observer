/**
 * Context-window model (design.md §3.1): synthetic event streams for the before/after logic,
 * plus the whole-session fixture (fixtures/claude-code/compaction-full).
 */
import { join } from 'node:path';
import type { Compaction, ContextItem, ObsEvent, RawRef, SessionId } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { Assembler } from '../src/assembler';
import { IMAGE_TOKENS_EST, imageDims, imageTokensEst, visionHighRes } from '../src/blobs';
import { FIXTURES, fixtureFiles, ingestAll } from './helpers';
import { MemoryIngestRepo } from './memory-repo';

const SID = 'claude:00000000-0000-4000-8000-000000000001' as SessionId;
let line = 0;
const raw = (): RawRef => ({ fileId: 1, line, offset: line++ * 100, len: 99 });

function run(
  events: ObsEvent[],
  sessionId: SessionId = SID,
): { items: ContextItem[]; compactions: Compaction[] } {
  const a = new Assembler({
    sessionId,
    agent: 'claude-code',
    nativeId: 'x',
    adapterVersion: 2,
  });
  a.apply(events);
  const rows = a.drain();
  return { items: rows.contextItems, compactions: rows.compactions };
}

/** prompt → step 0 (tool_use) → result → step 1 (text) → compaction → attachment → step 2. */
function stream(keep: string[]): ObsEvent[] {
  line = 0;
  return [
    {
      type: 'turn/start',
      time: 1,
      raw: raw(),
      trigger: 'human',
      blocks: [{ role: 'user', kind: 'text', text: 'hello', nativeId: 'u1' }],
    },
    { type: 'step/start', time: 2, raw: raw(), nativeRequestId: 'm0' },
    {
      type: 'step/output',
      time: 2,
      raw: raw(),
      nativeRequestId: 'm0',
      blocks: [
        { role: 'assistant', kind: 'tool_use', text: '{}', toolCallId: 't1', nativeId: 'a1' },
      ],
    },
    {
      type: 'tool/call',
      time: 2,
      raw: raw(),
      nativeCallId: 't1',
      nativeRequestId: 'm0',
      name: 'Read',
      kind: 'builtin',
      input: {},
    },
    {
      type: 'tool/result',
      time: 3,
      raw: raw(),
      nativeCallId: 't1',
      nativeId: 'r1',
      status: 'ok',
      output: 'x'.repeat(400),
    },
    {
      type: 'step/output',
      time: 3,
      raw: raw(),
      blocks: [{ role: 'system', kind: 'meta', text: 'notice' }],
    },
    { type: 'step/start', time: 4, raw: raw(), nativeRequestId: 'm1' },
    {
      type: 'step/output',
      time: 4,
      raw: raw(),
      nativeRequestId: 'm1',
      blocks: [{ role: 'assistant', kind: 'text', text: 'done', nativeId: 'a2' }],
    },
    { type: 'turn/end', time: 5, raw: raw(), status: 'completed' },
    {
      type: 'compaction/start',
      time: 6,
      raw: raw(),
      trigger: 'auto',
      preTokens: 1000,
      postTokens: 100,
      keptNativeIds: keep,
      missing: ['prompt'],
    },
    { type: 'compaction/summary', time: 6, raw: raw(), text: 'summary', encrypted: false },
    { type: 'compaction/end', time: 6, raw: raw() },
    {
      type: 'step/output',
      time: 7,
      raw: raw(),
      blocks: [{ role: 'user', kind: 'attachment', text: 'file', nativeId: 'att' }],
    },
    {
      type: 'turn/start',
      time: 8,
      raw: raw(),
      trigger: 'human',
      blocks: [{ role: 'user', kind: 'text', text: 'next', nativeId: 'u2' }],
    },
    { type: 'step/start', time: 9, raw: raw(), nativeRequestId: 'm2' },
  ];
}

describe('context model', () => {
  it('adds each sent block at the next step and skips UI-only notices', () => {
    const { items } = run(stream([]));
    const epoch0 = items.filter((i) => i.epoch === 0);
    expect(epoch0.map((i) => [i.kind, i.addedStepSeq])).toEqual([
      ['message', 0], // prompt: first sent with step 0
      ['tool_use', 1], // step 0's own output is first sent with step 1
      ['tool_result', 1],
      ['message', 2], // step 1's text
    ]);
    expect(epoch0.find((i) => i.kind === 'tool_use')?.toolCallId).toBe('t1');
    expect(epoch0.find((i) => i.kind === 'tool_result')?.tokensEst).toBe(100);
  });

  it('drops the old epoch, records the shadowed range and places summary then kept items', () => {
    const { items, compactions } = run(stream(['a2', 'gone']));
    const c = compactions[0] as Compaction;
    const epoch0 = items.filter((i) => i.epoch === 0);
    for (const i of epoch0) {
      expect(i.droppedStepSeq).toBe(2);
      expect(i.droppedByCompactionSeq).toBe(0);
    }
    expect(c.shadowed).toEqual({ fromItemSeq: 0, toItemSeq: 3 });
    const keptBlock = epoch0[3]?.blockSeq as number;
    expect(c.keptRefs).toEqual([
      { kind: 'block', ref: keptBlock },
      { kind: 'native', ref: 'gone' },
    ]);
    const epoch1 = items.filter((i) => i.epoch === 1);
    expect(epoch1.map((i) => i.kind)).toEqual(['summary', 'kept', 'attachment', 'message']);
    expect(epoch1[0]?.blockSeq).toBe(c.summaryBlockSeq);
    expect(epoch1[1]).toMatchObject({ blockSeq: keptBlock, addedStepSeq: 2 });
    // Kept items come from the compaction record, so truncating it removes them too.
    expect(epoch1[1]?.raw).toEqual(c.raw);
    for (const i of epoch1) expect(i.droppedStepSeq).toBeUndefined();
    expect(c.beforeStepSeq).toBe(2);
  });

  it('places kept items before later content when no summary arrives', () => {
    const events = stream(['a2']).filter((e) => e.type !== 'compaction/summary');
    const { items } = run(events);
    expect(items.filter((i) => i.epoch === 1).map((i) => i.kind)).toEqual([
      'kept',
      'attachment',
      'message',
    ]);
  });
});

describe('context model on the whole-session fixture', () => {
  it('reconstructs the 208k → 12k compaction', async () => {
    const repo = new MemoryIngestRepo();
    await ingestAll(repo, await fixtureFiles(join(FIXTURES, 'compaction-full')));
    const items = new Map<number, ContextItem>();
    const comps = new Map<number, Compaction>();
    for (const b of repo.batches) {
      for (const i of b.contextItems) items.set(i.seq, i);
      for (const c of b.compactions) comps.set(c.seq, c);
    }
    expect(comps.size).toBe(1);
    const c = comps.get(0) as Compaction;
    expect([c.preTokens, c.postTokens]).toEqual([208861, 12422]);
    const all = [...items.values()].sort((x, y) => x.seq - y.seq);
    const before = all.filter((i) => i.epoch === 0);
    const after = all.filter((i) => i.epoch === 1);
    expect(before.length).toBeGreaterThan(100);
    for (const i of before) expect(i.droppedByCompactionSeq).toBe(0);
    expect(c.shadowed).toEqual({ fromItemSeq: before[0]?.seq, toItemSeq: before.at(-1)?.seq });
    expect(after[0]?.kind).toBe('summary');
    const kept = after.filter((i) => i.kind === 'kept');
    expect(kept.length).toBeGreaterThan(0);
    expect(c.keptRefs.filter((r) => r.kind === 'block')).toHaveLength(kept.length);
    // Item seqs are dense and unique.
    expect(all.map((i) => i.seq)).toEqual(all.map((_, i) => i));
  });
});

// --- More compaction shapes --------------------------------------------------------------

const ev = {
  prompt: (text: string, id: string): ObsEvent => ({
    type: 'turn/start',
    time: 1,
    raw: raw(),
    trigger: 'human',
    blocks: [{ role: 'user', kind: 'text', text, nativeId: id }],
  }),
  step: (m: string): ObsEvent => ({ type: 'step/start', time: 2, raw: raw(), nativeRequestId: m }),
  text: (m: string, id: string): ObsEvent => ({
    type: 'step/output',
    time: 2,
    raw: raw(),
    nativeRequestId: m,
    blocks: [{ role: 'assistant', kind: 'text', text: 'done', nativeId: id }],
  }),
  end: (): ObsEvent => ({ type: 'turn/end', time: 3, raw: raw(), status: 'completed' }),
  compact: (keep: string[]): ObsEvent[] => [
    {
      type: 'compaction/start',
      time: 4,
      raw: raw(),
      trigger: 'auto',
      keptNativeIds: keep,
      missing: ['prompt'],
    },
    { type: 'compaction/summary', time: 4, raw: raw(), text: 'summary', encrypted: false },
    { type: 'compaction/end', time: 4, raw: raw() },
  ],
};

const byEpoch = (items: ContextItem[], e: number) => items.filter((i) => i.epoch === e);

describe('context model: compaction shapes', () => {
  it('carries kept content through two compactions', () => {
    line = 0;
    const { items, compactions } = run([
      ev.prompt('a', 'u1'),
      ev.step('m0'),
      ev.text('m0', 'a1'),
      ev.end(),
      ...ev.compact(['a1']),
      ev.prompt('b', 'u2'),
      ev.step('m1'),
      ...ev.compact(['a1']),
      ev.prompt('c', 'u3'),
      ev.step('m2'),
    ]);
    const kept = items.find((i) => i.epoch === 0 && i.kind === 'message' && i.addedStepSeq === 1);
    const block = kept?.blockSeq as number;
    expect(compactions.map((c) => c.keptRefs)).toEqual([
      [{ kind: 'block', ref: block }],
      [{ kind: 'block', ref: block }],
    ]);
    for (const e of [1, 2]) {
      expect(byEpoch(items, e).map((i) => i.kind)).toEqual(['summary', 'kept', 'message']);
      expect(byEpoch(items, e)[1]?.blockSeq).toBe(block);
    }
    // Epoch 1 (summary, kept, prompt b) is dropped by the second compaction before step 2.
    for (const i of byEpoch(items, 1)) {
      expect(i).toMatchObject({ droppedStepSeq: 2, droppedByCompactionSeq: 1 });
    }
    expect(compactions.map((c) => [c.afterStepSeq, c.beforeStepSeq])).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it('handles back-to-back compactions with no request between them', () => {
    line = 0;
    const { items, compactions } = run([
      ev.prompt('a', 'u1'),
      ev.step('m0'),
      ev.text('m0', 'a1'),
      ev.end(),
      ...ev.compact(['a1']),
      ...ev.compact(['a1']),
      ev.prompt('b', 'u2'),
      ev.step('m1'),
    ]);
    expect(
      compactions.map((c) => [c.epochBefore, c.epochAfter, c.afterStepSeq, c.beforeStepSeq]),
    ).toEqual([
      [0, 1, 0, 1],
      [1, 2, 0, 1],
    ]);
    // Epoch 1 never reached a request: added and dropped at the same step.
    for (const i of byEpoch(items, 1)) {
      expect(i).toMatchObject({ addedStepSeq: 1, droppedStepSeq: 1, droppedByCompactionSeq: 1 });
    }
    expect(byEpoch(items, 2).map((i) => i.kind)).toEqual(['summary', 'kept', 'message']);
    expect(compactions[1]?.shadowed).toEqual({
      fromItemSeq: byEpoch(items, 1)[0]?.seq,
      toItemSeq: byEpoch(items, 1).at(-1)?.seq,
    });
  });

  it('handles a compaction before any step', () => {
    line = 0;
    const { items, compactions } = run([
      ev.prompt('a', 'u1'),
      ...ev.compact(['u1']),
      ev.step('m0'),
    ]);
    expect(compactions[0]).toMatchObject({ epochBefore: 0, epochAfter: 1, beforeStepSeq: 0 });
    expect(compactions[0]?.afterStepSeq).toBeUndefined();
    expect(byEpoch(items, 0)).toEqual([
      expect.objectContaining({ kind: 'message', addedStepSeq: 0, droppedStepSeq: 0 }),
    ]);
    expect(byEpoch(items, 1).map((i) => [i.kind, i.addedStepSeq])).toEqual([
      ['summary', 0],
      ['kept', 0],
    ]);
  });

  it('models a subagent transcript the same way', () => {
    line = 0;
    const sub = `${SID}/agent-a1b2c3` as SessionId;
    const { items, compactions } = run(
      [ev.prompt('a', 'u1'), ev.step('m0'), ev.text('m0', 'a1'), ...ev.compact([]), ev.step('m1')],
      sub,
    );
    expect(compactions[0]).toMatchObject({ sessionId: sub, beforeStepSeq: 1 });
    expect(new Set(items.map((i) => i.sessionId))).toEqual(new Set([sub]));
    expect(byEpoch(items, 0).every((i) => i.droppedByCompactionSeq === 0)).toBe(true);
    expect(byEpoch(items, 1).map((i) => i.kind)).toEqual(['summary']);
  });
});

describe('token estimates', () => {
  it('sizes thinking from the step output usage minus the visible output', () => {
    line = 0;
    const usage = (output: number): ObsEvent => ({
      type: 'step/usage',
      time: 2,
      raw: raw(),
      nativeRequestId: 'm0',
      usage: { input: 1, output },
    });
    const a = new Assembler({
      sessionId: SID,
      agent: 'claude-code',
      nativeId: 'x',
      adapterVersion: 2,
    });
    a.apply([
      ev.prompt('a', 'u1'),
      ev.step('m0'),
      {
        type: 'step/output',
        time: 2,
        raw: raw(),
        nativeRequestId: 'm0',
        blocks: [
          { role: 'assistant', kind: 'thinking', text: '', nativeId: 'a1' },
          { role: 'assistant', kind: 'text', text: 'x'.repeat(40), nativeId: 'a1' },
        ],
      },
      usage(500),
    ]);
    const thinking = (xs: ContextItem[]) =>
      xs.find((i) => i.addedStepSeq === 1 && i.tokensEst !== 10);
    const rows = a.drain();
    expect(thinking(rows.contextItems)?.tokensEst).toBe(490);
    const block = rows.contentBlocks.find((b) => b.kind === 'thinking');
    expect(block?.tokensEst).toBe(490);
    // A later usage update re-sizes it (and re-emits both rows).
    a.apply([usage(700)]);
    const again = a.drain();
    expect(again.contextItems.map((i) => i.tokensEst)).toEqual([690]);
    expect(again.contentBlocks.map((b) => [b.seq, b.tokensEst])).toEqual([[block?.seq, 690]]);
  });

  it('reads image dimensions and applies the vision scaling', () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 1000);
    new DataView(png.buffer).setUint32(20, 600);
    expect(imageDims(png)).toEqual({ w: 1000, h: 600 });
    expect(imageTokensEst(png)).toBe(800);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x20, 0x00]);
    expect(imageDims(gif)).toEqual({ w: 16, h: 32 });
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58,
      0x03, 0x20, 0x03,
    ]);
    expect(imageDims(jpeg)).toEqual({ w: 800, h: 600 });
    const webp = new Uint8Array(30);
    webp.set([...'RIFF'].map((c) => c.charCodeAt(0)));
    webp.set(
      [...'WEBPVP8X'].map((c) => c.charCodeAt(0)),
      8,
    );
    webp.set([0x7f, 0x07, 0x00, 0x37, 0x04, 0x00], 24); // 1920 x 1080
    expect(imageDims(webp)).toEqual({ w: 1920, h: 1080 });
    // A 1920 x 1080 screenshot is scaled to ~1.15 MP: ≈ 1534 tokens.
    expect(imageTokensEst(webp)).toBe(1534);
    // High-resolution models keep it at full size (2765 tokens); an older model id does not.
    expect(imageTokensEst(webp, 'claude-opus-4-7')).toBe(2765);
    expect(imageTokensEst(webp, 'claude-sonnet-5')).toBe(2765);
    expect(imageTokensEst(webp, 'claude-opus-4-6')).toBe(1534);
    expect(imageTokensEst(webp, 'claude-opus-4-20250514')).toBe(1534);
    expect(visionHighRes('claude-fable-5-1')).toBe(true);
    expect(visionHighRes('claude-haiku-4-5')).toBe(false);
    // 4000 x 3000 on a high-res model: scaled to 3.75 MP, capped at 4784 tokens.
    new DataView(png.buffer).setUint32(16, 4000);
    new DataView(png.buffer).setUint32(20, 3000);
    expect(imageTokensEst(png, 'claude-opus-5')).toBe(4784);
    expect(imageTokensEst(new Uint8Array([1, 2, 3]))).toBe(IMAGE_TOKENS_EST);
  });

  it("sizes images that precede the first request with the next step's model", () => {
    line = 0;
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 1920);
    new DataView(png.buffer).setUint32(20, 1080);
    const a = new Assembler({
      sessionId: SID,
      agent: 'claude-code',
      nativeId: 'x',
      adapterVersion: 2,
    });
    a.apply([
      {
        type: 'turn/start',
        time: 1,
        raw: raw(),
        trigger: 'human',
        blocks: [
          {
            role: 'user',
            kind: 'image',
            data: Buffer.from(png).toString('base64'),
            mediaType: 'image/png',
            nativeId: 'u1',
          },
        ],
      },
    ]);
    expect(a.drain().contentBlocks.map((b) => b.tokensEst)).toEqual([1534]); // no model yet
    a.apply([
      { type: 'step/start', time: 2, raw: raw(), nativeRequestId: 'm0', model: 'claude-opus-4-7' },
    ]);
    const rows = a.drain();
    expect(rows.contentBlocks.map((b) => b.tokensEst)).toEqual([2765]);
    expect(rows.contextItems.map((i) => i.tokensEst)).toEqual([2765]);
  });
});
