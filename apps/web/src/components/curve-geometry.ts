/**
 * Pure geometry of the context curve (design.md §7): x = step, y = context tokens; a compaction
 * is a drop drawn between the last step before it and the first step after it.
 */
import type { ContextCurve, CurveCompaction, CurvePoint } from '@agent-observer/model';

export interface CurveLayout {
  width: number;
  height: number;
  pad: { left: number; right: number; top: number; bottom: number };
}

export interface CurveGeometry {
  /** SVG path of the line; gaps where a step reported no size and at every compaction. */
  path: string;
  /** Plotted points (steps with a context size). */
  dots: { stepSeq: number; turnSeq: number; x: number; y: number; tokens: number }[];
  markers: { c: CurveCompaction; x: number; yPre: number | null; yPost: number | null }[];
  yMax: number;
  ticks: { y: number; value: number }[];
  xOf(stepSeq: number): number;
  /** Step nearest to an x coordinate (for hover / click). */
  stepAt(x: number): number | null;
}

/** A round axis maximum ≥ v (1, 2, 2.5, 5 × 10^n). */
export function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

export function curveGeometry(curve: ContextCurve, layout: CurveLayout): CurveGeometry {
  const { width, height, pad } = layout;
  const pts: CurvePoint[] = curve.points;
  const n = pts.length;
  // One slot past the last step when a compaction has not been followed by a step yet.
  const trailing = curve.compactions.some((c) => c.beforeStepSeq === undefined) ? 1 : 0;
  const slots = Math.max(1, n - 1 + trailing);
  const plotW = Math.max(1, width - pad.left - pad.right);
  const plotH = Math.max(1, height - pad.top - pad.bottom);
  const xOf = (s: number) => pad.left + (n + trailing <= 1 ? plotW / 2 : (s / slots) * plotW);
  const top = Math.max(
    0,
    ...pts.map((p) => p.contextTokens ?? 0),
    ...curve.compactions.map((c) => c.preTokens ?? 0),
  );
  const yMax = niceMax(top);
  const yOf = (t: number) => pad.top + plotH - (t / yMax) * plotH;
  const dots: CurveGeometry['dots'] = [];
  let path = '';
  let pen = false;
  let epoch: number | undefined;
  for (const p of pts) {
    if (p.contextTokens === null) {
      pen = false;
      continue;
    }
    // A new epoch starts after a compaction: the drop is drawn by its marker, not the line.
    if (p.epoch !== epoch) pen = false;
    epoch = p.epoch;
    const x = xOf(p.stepSeq);
    const y = yOf(p.contextTokens);
    path += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    pen = true;
    dots.push({ stepSeq: p.stepSeq, turnSeq: p.turnSeq, x, y, tokens: p.contextTokens });
  }
  // Compactions between the same two steps (back to back) sit side by side, 8 px apart.
  const groups = new Map<string, number>();
  const slotOf = curve.compactions.map((c) => {
    const k = `${c.afterStepSeq ?? -1}:${c.beforeStepSeq ?? -1}`;
    const i = groups.get(k) ?? 0;
    groups.set(k, i + 1);
    return { k, i };
  });
  const markers = curve.compactions.map((c, idx) => {
    const a = c.afterStepSeq ?? -1;
    const b = c.beforeStepSeq ?? a + 1;
    const { k, i } = slotOf[idx] ?? { k: '', i: 0 };
    const count = groups.get(k) ?? 1;
    return {
      c,
      x: (xOf(Math.max(0, a)) + xOf(b)) / 2 + (i - (count - 1) / 2) * 8,
      yPre: c.preTokens !== undefined ? yOf(c.preTokens) : null,
      yPost: c.postTokens !== undefined ? yOf(c.postTokens) : null,
    };
  });
  const ticks = [0, 0.5, 1].map((f) => ({ value: yMax * f, y: yOf(yMax * f) }));
  const stepAt = (x: number): number | null => {
    if (n === 0) return null;
    const s = Math.round(((x - pad.left) / plotW) * slots);
    return Math.min(n - 1, Math.max(0, s));
  };
  return { path, dots, markers, yMax, ticks, xOf, stepAt };
}

/** Per-turn step numbers, as the ledger shows them: step seq → (turn seq, index in the turn). */
export function stepNumbers(
  points: CurvePoint[],
): Map<number, { turnSeq: number; inTurn: number }> {
  const out = new Map<number, { turnSeq: number; inTurn: number }>();
  const count = new Map<number, number>();
  for (const p of [...points].sort((a, b) => a.stepSeq - b.stepSeq)) {
    const n = count.get(p.turnSeq) ?? 0;
    count.set(p.turnSeq, n + 1);
    out.set(p.stepSeq, { turnSeq: p.turnSeq, inTurn: n });
  }
  return out;
}

/** "turn 3 · step 2" (1-based, like the ledger); `fallback` for steps not on the curve. */
export function stepLabel(
  numbers: Map<number, { turnSeq: number; inTurn: number }>,
  stepSeq: number,
  fallback = `step #${stepSeq}`,
): string {
  const n = numbers.get(stepSeq);
  return n ? `turn ${n.turnSeq + 1} · step ${n.inTurn + 1}` : fallback;
}
