import type { ContextCurve } from '@agent-observer/model';
import { describe, expect, it } from 'vitest';
import { curveGeometry, niceMax, stepLabel, stepNumbers } from './curve-geometry';
import { diffLines, systemLines } from './line-diff';

const layout = { width: 110, height: 60, pad: { left: 10, right: 0, top: 0, bottom: 10 } };
const point = (stepSeq: number, contextTokens: number | null, epoch = 0) => ({
  stepSeq,
  turnSeq: 0,
  contextTokens,
  outputTokens: 0,
  epoch,
  at: null,
});

describe('context curve geometry', () => {
  it('plots steps left to right and breaks the line where a size is missing', () => {
    const curve: ContextCurve = {
      points: [point(0, 100), point(1, null), point(2, 200)],
      compactions: [],
      contextItemCount: 0,
    };
    const g = curveGeometry(curve, layout);
    expect(g.yMax).toBe(200);
    expect(g.dots.map((d) => d.x)).toEqual([10, 110]);
    expect(g.path).toBe('M10.0,25.0M110.0,0.0');
    expect(g.stepAt(60)).toBe(1);
    expect(g.stepAt(-50)).toBe(0);
  });

  it('places a compaction between its steps, or past the end when none followed', () => {
    const followed: ContextCurve = {
      points: [point(0, 1000), point(1, 2000), point(2, 100, 1)],
      compactions: [
        {
          seq: 0,
          trigger: 'auto',
          at: null,
          epochBefore: 0,
          epochAfter: 1,
          afterStepSeq: 1,
          beforeStepSeq: 2,
          preTokens: 2100,
          postTokens: 120,
        },
      ],
      contextItemCount: 0,
    };
    const g = curveGeometry(followed, layout);
    expect(g.markers[0]?.x).toBe(85);
    expect(g.yMax).toBe(2500);
    const open = curveGeometry(
      {
        ...followed,
        points: followed.points.slice(0, 2),
        compactions: followed.compactions.map(({ beforeStepSeq: _, ...c }) => c),
      },
      layout,
    );
    // Two steps plus one trailing slot: the drop sits after the last step.
    expect(open.markers[0]?.x).toBe(85);
    expect(open.dots.at(-1)?.x).toBe(60);
  });

  it('breaks the line at a compaction and stacks back-to-back markers', () => {
    const k = (seq: number) => ({
      seq,
      trigger: 'auto' as const,
      at: null,
      epochBefore: seq,
      epochAfter: seq + 1,
      afterStepSeq: 1,
      beforeStepSeq: 2,
    });
    const g = curveGeometry(
      {
        points: [point(0, 10), point(1, 20), point(2, 5, 2)],
        compactions: [k(0), k(1)],
        contextItemCount: 0,
      },
      layout,
    );
    // Epoch 2 starts a new subpath instead of a diagonal through the drop.
    expect(g.path).toBe('M10.0,25.0L60.0,0.0M110.0,37.5');
    expect(g.markers.map((m) => m.x)).toEqual([81, 89]);
  });

  it('numbers steps per turn like the ledger', () => {
    const pts = [point(0, 1), { ...point(1, 1), turnSeq: 1 }, { ...point(2, 1), turnSeq: 1 }];
    const n = stepNumbers(pts);
    expect([0, 1, 2].map((s) => stepLabel(n, s))).toEqual([
      'turn 1 · step 1',
      'turn 2 · step 1',
      'turn 2 · step 2',
    ]);
    expect(stepLabel(n, 9)).toBe('step #9');
  });

  it('rounds the axis maximum', () => {
    expect([niceMax(208861), niceMax(12), niceMax(0)]).toEqual([250000, 20, 1]);
  });
});

describe('line diff', () => {
  it('keeps common lines and marks additions and deletions', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])).toEqual([
      { op: 'same', text: 'a' },
      { op: 'del', text: 'b' },
      { op: 'add', text: 'x' },
      { op: 'same', text: 'c' },
      { op: 'add', text: 'd' },
    ]);
  });

  it('reads Anthropic system blocks', () => {
    expect(
      systemLines(
        JSON.stringify([
          { type: 'text', text: 'a\nb' },
          { type: 'text', text: 'c' },
        ]),
      ),
    ).toEqual(['a', 'b', 'c']);
  });
});
