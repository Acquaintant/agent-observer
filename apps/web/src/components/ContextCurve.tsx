/**
 * Context curve (design.md §7): context tokens per step as a 2px line, each compaction as a drop
 * (dashed pre → post segment) between the steps around it. Hover shows a crosshair and tooltip;
 * click (or Enter) jumps to the step in the ledger; dragging brushes a range and jumps to its
 * first step. A table view lists the same numbers.
 */
import type { CurveCompaction } from '@agent-observer/model';
import { type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useCurve } from '../api/client';
import { jumpToStep, useUi } from '../state/selection';
import { curveGeometry, stepLabel, stepNumbers } from './curve-geometry';
import { tokens } from './format';

const HEIGHT = 132;
const PAD = { left: 44, right: 12, top: 12, bottom: 20 };

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      if (e) setW(Math.max(200, Math.floor(e.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function compactionLabel(c: CurveCompaction): string {
  return `${tokens(c.preTokens)} → ${tokens(c.postTokens)}`;
}

export function ContextCurve({
  sessionId,
  contextWindow,
  onCompaction,
}: {
  sessionId: string;
  contextWindow: number | null;
  onCompaction?: (c: CurveCompaction) => void;
}) {
  const q = useCurve(sessionId);
  const [wrap, width] = useWidth<HTMLDivElement>();
  /** Plot width: the wrapper minus its horizontal padding. */
  const svgW = width - 32;
  const [hover, setHover] = useState<number | null>(null);
  const [brush, setBrush] = useState<{ from: number; to: number } | null>(null);
  const drag = useRef<number | null>(null);
  const selected = useUi((s) => s.selected);
  const curve = q.data;
  const g = useMemo(
    () => (curve ? curveGeometry(curve, { width: svgW, height: HEIGHT, pad: PAD }) : null),
    [curve, svgW],
  );
  const numbers = useMemo(() => stepNumbers(curve?.points ?? []), [curve?.points]);
  if (q.error)
    return <p className="px-4 py-2 text-xs text-rose-600">{(q.error as Error).message}</p>;
  if (!curve || !g)
    return (
      <div ref={wrap} className="h-[132px] px-4 text-xs text-zinc-400">
        loading curve…
      </div>
    );
  const points = curve.points;
  if (points.length === 0)
    return (
      <div ref={wrap} className="px-4 py-2 text-xs text-zinc-500">
        No steps yet.
      </div>
    );

  const turnOf = (s: number) => points[s]?.turnSeq ?? 0;
  const jump = (s: number) => jumpToStep(sessionId, turnOf(s), s);
  const localX = (e: PointerEvent<SVGSVGElement>) =>
    e.clientX - e.currentTarget.getBoundingClientRect().left;
  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    const s = g.stepAt(localX(e));
    if (s === null) return;
    drag.current = s;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const s = g.stepAt(localX(e));
    setHover(s);
    if (drag.current !== null && s !== null && s !== drag.current)
      setBrush({ from: Math.min(drag.current, s), to: Math.max(drag.current, s) });
  };
  const onUp = (e: PointerEvent<SVGSVGElement>) => {
    const start = drag.current;
    drag.current = null;
    const s = g.stepAt(localX(e));
    if (start === null || s === null) return;
    if (s === start) setBrush(null);
    jump(Math.min(start, s));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = hover ?? (selected?.kind === 'step' ? selected.stepSeq : points.length - 1);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = Math.min(
        points.length - 1,
        Math.max(0, cur + (e.key === 'ArrowRight' ? 1 : -1)),
      );
      setHover(next);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      jump(cur);
    } else if (e.key === 'Escape') setBrush(null);
  };

  const hp = hover !== null ? points[hover] : undefined;
  const hx = hover !== null ? g.xOf(hover) : 0;
  const sel =
    selected?.kind === 'step' && selected.sessionId === sessionId ? selected.stepSeq : null;
  const windowY =
    contextWindow !== null && contextWindow <= g.yMax
      ? PAD.top + (HEIGHT - PAD.top - PAD.bottom) * (1 - contextWindow / g.yMax)
      : null;
  const peak = Math.max(0, ...points.map((p) => p.contextTokens ?? 0));
  const nk = curve.compactions.length;
  const label = `Context tokens per step: ${points.length} steps, peak ${tokens(peak)}, ${nk} ${nk === 1 ? 'compaction' : 'compactions'}${curve.compactions.map((c) => ` (${compactionLabel(c)})`).join('')}. Arrow keys move, Enter opens the step.`;
  const cur = hover ?? sel ?? points.length - 1;

  return (
    <div ref={wrap} className="relative border-b border-zinc-200 px-4 pt-1 dark:border-zinc-800">
      <div className="flex items-baseline gap-3 text-xs text-zinc-500">
        <span className="font-medium text-zinc-700 dark:text-zinc-300">
          Context tokens per step
        </span>
        <span>peak {tokens(peak)}</span>
        {curve.compactions.map((c) => (
          <button
            key={c.seq}
            type="button"
            className="text-fuchsia-700 hover:underline dark:text-fuchsia-300"
            onClick={() => onCompaction?.(c)}
          >
            ◆ {c.trigger} {compactionLabel(c)}
          </button>
        ))}
        {nk > 0 ? (
          <span title="pre and post sizes are the ones the agent reported with the compaction">
            ● pre / ○ post (reported by the compaction)
          </span>
        ) : null}
        {brush ? (
          <button type="button" className="text-sky-600" onClick={() => setBrush(null)}>
            {stepLabel(numbers, brush.from)} – {stepLabel(numbers, brush.to)} ✕
          </button>
        ) : null}
      </div>
      <div
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={points.length - 1}
        aria-valuenow={cur}
        aria-valuetext={`${stepLabel(numbers, cur)}: ${points[cur]?.contextTokens != null ? `${tokens(points[cur]?.contextTokens)} context tokens` : 'no context size reported'}`}
        tabIndex={0}
        onKeyDown={onKey}
        className="outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
      >
        <svg
          width={svgW}
          height={HEIGHT}
          aria-hidden="true"
          className="block cursor-crosshair touch-none select-none"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerLeave={() => {
            if (drag.current === null) setHover(null);
          }}
        >
          {g.ticks.map((t) => (
            <g key={t.value}>
              <line
                x1={PAD.left}
                x2={svgW - PAD.right}
                y1={t.y}
                y2={t.y}
                className="stroke-zinc-200 dark:stroke-zinc-800"
                strokeWidth={1}
              />
              <text
                x={PAD.left - 6}
                y={t.y + 3}
                textAnchor="end"
                className="fill-zinc-500 text-[10px] tabular-nums"
              >
                {tokens(t.value)}
              </text>
            </g>
          ))}
          {windowY !== null ? (
            <line
              x1={PAD.left}
              x2={svgW - PAD.right}
              y1={windowY}
              y2={windowY}
              strokeDasharray="2 3"
              className="stroke-zinc-400"
            >
              <title>context window {tokens(contextWindow)}</title>
            </line>
          ) : null}
          {brush ? (
            <rect
              x={g.xOf(brush.from)}
              y={PAD.top}
              width={Math.max(1, g.xOf(brush.to) - g.xOf(brush.from))}
              height={HEIGHT - PAD.top - PAD.bottom}
              className="fill-sky-500/10"
            />
          ) : null}
          <path
            d={g.path}
            fill="none"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            className="stroke-sky-600 dark:stroke-sky-400"
          />
          {g.markers.map((m) => (
            <g
              key={m.c.seq}
              className="cursor-pointer"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => {
                e.stopPropagation();
                onCompaction?.(m.c);
              }}
            >
              <line
                x1={m.x}
                x2={m.x}
                y1={m.yPre ?? PAD.top}
                y2={m.yPost ?? HEIGHT - PAD.bottom}
                strokeWidth={2}
                strokeDasharray="3 2"
                className="stroke-fuchsia-600 dark:stroke-fuchsia-400"
              />
              {m.yPre !== null ? (
                <circle
                  cx={m.x}
                  cy={m.yPre}
                  r={4}
                  className="fill-fuchsia-600 dark:fill-fuchsia-400"
                >
                  <title>before compaction (reported): {tokens(m.c.preTokens)}</title>
                </circle>
              ) : null}
              {m.yPost !== null ? (
                <circle
                  cx={m.x}
                  cy={m.yPost}
                  r={4}
                  strokeWidth={2}
                  className="fill-white stroke-fuchsia-600 dark:fill-zinc-950 dark:stroke-fuchsia-400"
                >
                  <title>
                    after compaction (reported by the compaction, not a request):{' '}
                    {tokens(m.c.postTokens)}
                  </title>
                </circle>
              ) : null}
              <rect
                x={m.x - 8}
                y={PAD.top}
                width={16}
                height={HEIGHT - PAD.top - PAD.bottom}
                fill="transparent"
              >
                <title>
                  compaction {m.c.trigger}: {compactionLabel(m.c)}
                </title>
              </rect>
            </g>
          ))}
          {sel !== null ? (
            <line
              x1={g.xOf(sel)}
              x2={g.xOf(sel)}
              y1={PAD.top}
              y2={HEIGHT - PAD.bottom}
              className="stroke-sky-500/60"
              strokeWidth={1}
            />
          ) : null}
          {hp ? (
            <g pointerEvents="none">
              <line
                x1={hx}
                x2={hx}
                y1={PAD.top}
                y2={HEIGHT - PAD.bottom}
                className="stroke-zinc-400"
                strokeWidth={1}
              />
              {hp.contextTokens !== null ? (
                <circle
                  cx={hx}
                  cy={g.dots.find((d) => d.stepSeq === hp.stepSeq)?.y ?? 0}
                  r={4}
                  strokeWidth={2}
                  className="fill-sky-600 stroke-white dark:fill-sky-400 dark:stroke-zinc-950"
                />
              ) : null}
            </g>
          ) : null}
          <text x={PAD.left} y={HEIGHT - 4} className="fill-zinc-500 text-[10px]">
            {stepLabel(numbers, 0)}
          </text>
          <text
            x={svgW - PAD.right}
            y={HEIGHT - 4}
            textAnchor="end"
            className="fill-zinc-500 text-[10px]"
          >
            {stepLabel(numbers, points.length - 1)}
          </text>
        </svg>
      </div>
      {hp ? (
        <div
          className="pointer-events-none absolute top-6 z-10 rounded border border-zinc-200 bg-white px-2 py-1 text-xs shadow dark:border-zinc-700 dark:bg-zinc-900"
          style={{ left: Math.min(hx + 24, width - 180) }}
        >
          <div className="font-medium">{stepLabel(numbers, hp.stepSeq)}</div>
          <div className="tabular-nums">
            {hp.contextTokens !== null
              ? `context ${tokens(hp.contextTokens)}`
              : 'no context size (synthetic or failed request)'}
          </div>
          <div className="tabular-nums text-zinc-500">
            out {tokens(hp.outputTokens)} · epoch {hp.epoch}
          </div>
        </div>
      ) : null}
      <details className="pb-1 text-xs text-zinc-500">
        <summary className="cursor-pointer">table</summary>
        <div className="max-h-48 overflow-auto">
          <table className="w-full text-left tabular-nums">
            <thead>
              <tr>
                <th className="pr-3 font-medium">turn · step</th>
                <th className="pr-3 font-medium">epoch</th>
                <th className="pr-3 font-medium">context</th>
                <th className="font-medium">output</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.stepSeq}>
                  <td className="pr-3">
                    <button type="button" className="text-sky-600" onClick={() => jump(p.stepSeq)}>
                      {stepLabel(numbers, p.stepSeq)}
                    </button>
                  </td>
                  <td className="pr-3">{p.epoch}</td>
                  <td className="pr-3">{p.contextTokens ?? '–'}</td>
                  <td>{p.outputTokens}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {curve.compactions.map((c) => (
            <p key={c.seq}>
              compaction {c.seq + 1}: {c.trigger}, {c.preTokens ?? '–'} → {c.postTokens ?? '–'}{' '}
              tokens (reported), after{' '}
              {c.afterStepSeq !== undefined ? stepLabel(numbers, c.afterStepSeq) : '–'}, before{' '}
              {c.beforeStepSeq !== undefined
                ? stepLabel(numbers, c.beforeStepSeq)
                : 'the next request (not sent yet)'}
            </p>
          ))}
        </div>
      </details>
    </div>
  );
}
