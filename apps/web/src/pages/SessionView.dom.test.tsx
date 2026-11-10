// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useUi } from '../state/selection';
import { compaction, curve, SID, tree } from '../testing/data';
import { byText, click, type Rendered, render } from '../testing/dom';
import { SessionView } from './SessionView';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
const step = (seq: number, seqInTurn: number, turnSeq: number, contextEpoch: number) => ({
  sessionId: SID,
  seq,
  seqInTurn,
  turnSeq,
  contextEpoch,
  usage,
});
const turn = (seq: number) => ({
  sessionId: SID,
  seq,
  status: 'completed',
  usage,
  stats: { usage },
});
const detail = (seq: number, steps: ReturnType<typeof step>[]) => ({
  turn: turn(seq),
  steps,
  blocks: [],
  toolCalls: [],
  hooks: [],
  compactions: [],
});
const session = encodeURIComponent(SID);
const routes = {
  [`/api/sessions/${session}/tree`]: tree,
  [`/api/sessions/${session}/curve`]: curve,
  [`/api/sessions/${session}/turns`]: [turn(0), turn(1)],
  [`/api/turns/${encodeURIComponent(`${SID}#t0`)}`]: detail(0, [
    step(0, 0, 0, 0),
    step(1, 1, 0, 0),
  ]),
  [`/api/turns/${encodeURIComponent(`${SID}#t1`)}`]: detail(1, [
    step(2, 0, 1, 0),
    step(3, 1, 1, 1),
  ]),
  [`/api/compactions/${encodeURIComponent(`${SID}#k0`)}`]: compaction,
  '/api/status': { ok: true },
};

const ledger = (c: HTMLElement) => c.querySelector('[role="tree"]');
const button = (c: HTMLElement, text: string | RegExp) => byText(c, 'button', text)[0];
const detailTab = (c: HTMLElement, label: string) =>
  byText(c, '[role="tab"]', label).find((t) => t.closest('.hidden') === null);

async function openCompactions(c: HTMLElement): Promise<void> {
  await click(button(c, 'Compactions (1)'));
  await click(detailTab(c, '被压掉的内容'));
  expect(ledger(c)).toBeNull();
}

let r: Rendered | undefined;
beforeEach(() => useUi.getState().reset());
afterEach(() => {
  r?.unmount();
  r = undefined;
});

describe('jumping from the Compactions tab', () => {
  it('a step link opens the ledger on that step', async () => {
    r = await render(<SessionView sessionId={SID} />, routes);
    const c = r.container;
    await openCompactions(c);
    await click(button(c, /turn 1 · step 1 ↗/));
    expect(ledger(c)).not.toBeNull();
    const ui = useUi.getState();
    expect(ui.selected).toEqual({ kind: 'step', sessionId: SID, turnSeq: 0, stepSeq: 0 });
    // The ledger took the scroll request.
    expect(ui.focus).toBeNull();
    // The hidden detail does not keep the ledger dimmed.
    expect(ui.shade).toBeNull();
  });

  it('coming back finds the same detail tab, dimming its steps again', async () => {
    r = await render(<SessionView sessionId={SID} />, routes);
    const c = r.container;
    await openCompactions(c);
    await click(button(c, /turn 1 · step 1 ↗/));
    await click(button(c, 'Compactions (1)'));
    expect(ledger(c)).toBeNull();
    expect(detailTab(c, '被压掉的内容')?.getAttribute('aria-selected')).toBe('true');
    expect(useUi.getState().shade).toEqual({ sessionId: SID, epoch: 0 });
  });

  it('a step chosen on the context curve opens the ledger too', async () => {
    r = await render(<SessionView sessionId={SID} />, routes);
    const c = r.container;
    await openCompactions(c);
    const slider = c.querySelector('[role="slider"]');
    if (!slider) throw new Error('no curve');
    await act(async () => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(ledger(c)).not.toBeNull();
    expect(useUi.getState().selected).toMatchObject({ kind: 'step', stepSeq: 3 });
  });
});

describe('the Compactions tab before it is opened', () => {
  it('does not load a compaction', async () => {
    r = await render(<SessionView sessionId={SID} />, routes);
    expect(r.requests.filter((x) => x.startsWith('/api/compactions/'))).toEqual([]);
  });
});
