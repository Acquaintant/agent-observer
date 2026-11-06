/** Ledger (design.md §7): Turn / Step / ToolCall / Compaction / header-change rows, virtualized. */
import type { Turn, TurnDetail } from '@agent-observer/model';
import { useVirtualizer } from '@tanstack/react-virtual';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useTurnDetails, useTurnsOf } from '../api/client';
import { useUi } from '../state/selection';
import { Badge, ToolStatus } from './common';
import { readFollow, scrolledAwayUp, writeFollow } from './follow';
import { duration, shortModel, tokens, totalTokens, turnIdOf } from './format';
import { buildRows, defaultExpanded, type LedgerRow } from './ledger-rows';

function useLedgerRows(rootId: string): LedgerRow[] {
  const expandedTurns = useUi((s) => s.expandedTurns);
  const expandedSubagents = useUi((s) => s.expandedSubagents);
  const sessionIds = useMemo(
    () => [
      rootId,
      ...Object.keys(expandedSubagents).filter((k) => expandedSubagents[k] && k !== rootId),
    ],
    [rootId, expandedSubagents],
  );
  const turnResults = useTurnsOf(sessionIds);
  const turnsBySession = new Map<string, Turn[] | undefined>();
  sessionIds.forEach((id, i) => {
    turnsBySession.set(id, turnResults[i]?.data);
  });
  const isTurnExpanded = (id: string, _t: Turn, index: number, count: number) =>
    expandedTurns[id] ?? defaultExpanded(index, count);
  const wanted: { id: string; live: boolean }[] = [];
  for (const [sid, turns] of turnsBySession) {
    turns?.forEach((t, i) => {
      const id = turnIdOf(sid, t.seq);
      if (isTurnExpanded(id, t, i, turns.length)) wanted.push({ id, live: t.status === 'open' });
    });
  }
  const detailResults = useTurnDetails(wanted);
  const details = new Map<string, TurnDetail | undefined>();
  wanted.forEach((w, i) => {
    details.set(w.id, detailResults[i]?.data);
  });
  return buildRows(rootId, { turnsBySession, details, isTurnExpanded, expandedSubagents });
}

/** Keyboard activation for clickable rows (Enter / Space trigger the row's click). */
function onEnter(e: KeyboardEvent<HTMLDivElement>): void {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    e.currentTarget.click();
  }
}

function indent(depth: number): { paddingLeft: string } {
  return { paddingLeft: `${0.75 + depth * 1.1}rem` };
}

/** Epoch of the content a row belongs to (for dimming shadowed steps). */
function epochOf(row: LedgerRow, epochs: Map<string, number>): number | undefined {
  if (row.kind === 'step') return row.step.contextEpoch;
  if (row.kind === 'tool') return epochs.get(`${row.sessionId}:${row.tool.stepSeq}`);
  return undefined;
}

function RowView({ row }: { row: LedgerRow }) {
  const select = useUi((s) => s.select);
  const selected = useUi((s) => s.selected);
  const toggleTurn = useUi((s) => s.toggleTurn);
  const toggleSubagent = useUi((s) => s.toggleSubagent);
  const base =
    'flex h-full items-center gap-2 border-b border-zinc-100 pr-3 text-sm dark:border-zinc-900';
  switch (row.kind) {
    case 'turn': {
      const t = row.turn;
      const isSel =
        selected?.kind === 'turn' &&
        selected.sessionId === row.sessionId &&
        selected.turnSeq === t.seq;
      return (
        <div
          className={`${base} cursor-pointer bg-zinc-50 font-medium dark:bg-zinc-900 ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''}`}
          style={indent(row.depth)}
          onClick={() => select({ kind: 'turn', sessionId: row.sessionId, turnSeq: t.seq })}
          role="treeitem"
          tabIndex={0}
          onKeyDown={onEnter}
        >
          <button
            type="button"
            className="w-4 text-zinc-400"
            onClick={(e) => {
              e.stopPropagation();
              toggleTurn(row.key, row.expanded);
            }}
          >
            {row.expanded ? '▾' : '▸'}
          </button>
          <span>Turn {t.seq + 1}</span>
          <Badge className="bg-zinc-200 dark:bg-zinc-800">{t.trigger}</Badge>
          {t.status !== 'completed' ? (
            <Badge className="bg-amber-100 dark:bg-amber-900/40">{t.status}</Badge>
          ) : null}
          <span className="min-w-0 flex-1 truncate font-normal text-zinc-600 dark:text-zinc-400">
            {t.promptPreview}
          </span>
          <span className="text-xs font-normal tabular-nums text-zinc-500">
            {duration(t.durationMs)} · {t.stepCount} steps · {tokens(totalTokens(t.usage))} tok
          </span>
        </div>
      );
    }
    case 'step': {
      const s = row.step;
      const isSel =
        selected?.kind === 'step' &&
        selected.sessionId === row.sessionId &&
        selected.stepSeq === s.seq;
      return (
        <div
          className={`${base} cursor-pointer ${isSel ? 'bg-sky-50 dark:bg-sky-950' : 'hover:bg-zinc-50 dark:hover:bg-zinc-900'}`}
          style={indent(row.depth)}
          onClick={() =>
            select({
              kind: 'step',
              sessionId: row.sessionId,
              turnSeq: row.turn.seq,
              stepSeq: s.seq,
            })
          }
          role="treeitem"
          tabIndex={0}
          onKeyDown={onEnter}
        >
          <span className="text-zinc-500">Step {s.seqInTurn + 1}</span>
          <span className="text-xs text-zinc-500">{shortModel(s.model)}</span>
          {s.ttftMs !== undefined ? (
            <span className="text-xs text-zinc-500">ttft {duration(s.ttftMs)}</span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">
            {row.text}
          </span>
          <span className="text-xs tabular-nums text-zinc-500" title="context tokens">
            ctx {tokens(s.contextTokens)} · out {tokens(s.usage.output)}
          </span>
          {s.stopReason ? <span className="text-[11px] text-zinc-400">{s.stopReason}</span> : null}
        </div>
      );
    }
    case 'tool': {
      const c = row.tool;
      const isSel =
        selected?.kind === 'tool' &&
        selected.sessionId === row.sessionId &&
        selected.callId === c.nativeCallId;
      return (
        <div
          className={`${base} cursor-pointer ${isSel ? 'bg-sky-50 dark:bg-sky-950' : 'hover:bg-zinc-50 dark:hover:bg-zinc-900'}`}
          style={indent(row.depth)}
          onClick={() =>
            select({
              kind: 'tool',
              sessionId: row.sessionId,
              turnSeq: row.turn.seq,
              callId: c.nativeCallId,
            })
          }
          role="treeitem"
          tabIndex={0}
          onKeyDown={onEnter}
        >
          <span className="text-zinc-400">├</span>
          <span className="font-mono text-xs font-semibold">{c.name}</span>
          <ToolStatus status={c.status} />
          <span className="text-xs text-zinc-500">{duration(c.durationMs)}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-500">
            {c.inputSummary ?? ''}
          </span>
          {c.subagentSessionId ? (
            <button
              type="button"
              className="rounded border border-violet-300 px-1.5 text-xs text-violet-700 dark:border-violet-800 dark:text-violet-300"
              onClick={(e) => {
                e.stopPropagation();
                toggleSubagent(c.subagentSessionId as string);
              }}
            >
              {row.subExpanded ? '▾ subagent' : '▸ subagent'}
            </button>
          ) : null}
        </div>
      );
    }
    case 'compaction': {
      const k = row.compaction;
      return (
        <div
          className={`${base} cursor-pointer text-fuchsia-700 dark:text-fuchsia-300`}
          style={indent(row.depth)}
          onClick={() =>
            select({
              kind: 'compaction',
              sessionId: row.sessionId,
              turnSeq: row.turn.seq,
              seq: k.seq,
            })
          }
          role="treeitem"
          tabIndex={0}
          onKeyDown={onEnter}
        >
          ◆ compaction <Badge className="bg-fuchsia-100 dark:bg-fuchsia-900/40">{k.trigger}</Badge>
          <span className="tabular-nums">
            {tokens(k.preTokens)} → {tokens(k.postTokens)}
          </span>
          <span className="text-xs">{duration(k.durationMs)}</span>
        </div>
      );
    }
    case 'header': {
      const isSel =
        selected?.kind === 'header' &&
        selected.sessionId === row.sessionId &&
        selected.to === row.to;
      return (
        <div
          className={`${base} cursor-pointer text-xs text-zinc-500 ${isSel ? 'bg-sky-50 dark:bg-sky-950' : 'hover:bg-zinc-50 dark:hover:bg-zinc-900'}`}
          style={indent(row.depth)}
          onClick={() =>
            select({
              kind: 'header',
              sessionId: row.sessionId,
              turnSeq: row.turn.seq,
              to: row.to,
              ...(row.from ? { from: row.from } : {}),
            })
          }
          role="treeitem"
          tabIndex={0}
          onKeyDown={onEnter}
        >
          ⚙ {row.from ? 'request header changed' : 'request header'}{' '}
          <span className="font-mono">{row.to.slice(0, 10)}</span>
          {row.from ? <span className="text-sky-600">diff ↗</span> : null}
        </div>
      );
    }
    case 'loading':
      return (
        <div className={`${base} text-xs text-zinc-400`} style={indent(row.depth)}>
          loading…
        </div>
      );
    case 'subagent-end':
      return (
        <div className={`${base} text-xs text-violet-400`} style={indent(row.depth)}>
          └ end of subagent
        </div>
      );
  }
}

export function Ledger({ rootId, live = false }: { rootId: string; live?: boolean }) {
  const rows = useLedgerRows(rootId);
  const parent = useRef<HTMLDivElement>(null);
  const [follow, setFollowState] = useState(readFollow);
  const setFollow = (on: boolean) => {
    setFollowState(on);
    writeFollow(on);
  };
  const lastTop = useRef(0);
  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: (i) => (rows[i]?.kind === 'turn' ? 36 : 30),
    getItemKey: (i) => rows[i]?.key ?? i,
    overscan: 20,
  });
  const shade = useUi((s) => s.shade);
  const focus = useUi((s) => s.focus);
  const setFocus = useUi((s) => s.setFocus);
  const epochs = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows)
      if (r.kind === 'step') m.set(`${r.sessionId}:${r.step.seq}`, r.step.contextEpoch);
    return m;
  }, [rows]);
  // Scroll to a row requested by the curve or a jump link once it exists (its turn may be loading).
  useEffect(() => {
    if (!focus) return;
    const i = rows.findIndex((r) => r.key === focus);
    if (i >= 0) {
      v.scrollToIndex(i, { align: 'center' });
      setFocus(null);
    }
  }, [focus, rows, v, setFocus]);
  // 跟随最新: keep the newest row in view while live rows arrive over SSE (design.md §7).
  const lastKey = rows[rows.length - 1]?.key;
  useEffect(() => {
    if (!live || !follow || lastKey === undefined || focus) return;
    v.scrollToIndex(rows.length - 1, { align: 'end' });
  }, [live, follow, lastKey, rows.length, v, focus]);
  const onScroll = () => {
    const el = parent.current;
    if (!el) return;
    const now = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
    if (live && follow && scrolledAwayUp(lastTop.current, now)) setFollow(false);
    lastTop.current = now.top;
  };
  return (
    <div className="flex h-full flex-col">
      {live ? (
        <label className="flex shrink-0 items-center gap-1.5 border-b border-zinc-200 px-3 py-1 text-xs text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
          <input
            type="checkbox"
            checked={follow}
            onChange={(e) => setFollow(e.currentTarget.checked)}
          />
          跟随最新
        </label>
      ) : null}
      <div
        ref={parent}
        className="min-h-0 flex-1 overflow-auto"
        role="tree"
        aria-label="session ledger"
        onScroll={onScroll}
      >
        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
          {v.getVirtualItems().map((item) => {
            const row = rows[item.index];
            if (!row) return null;
            return (
              <div
                key={item.key}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  height: item.size,
                  transform: `translateY(${item.start}px)`,
                }}
              >
                <div
                  className={
                    shade &&
                    row.kind !== 'turn' &&
                    'sessionId' in row &&
                    row.sessionId === shade.sessionId &&
                    epochOf(row, epochs) === shade.epoch
                      ? 'h-full opacity-40'
                      : 'h-full'
                  }
                  title={
                    shade &&
                    'sessionId' in row &&
                    row.sessionId === shade.sessionId &&
                    epochOf(row, epochs) === shade.epoch
                      ? 'compacted away (shadowed)'
                      : undefined
                  }
                >
                  <RowView row={row} />
                </div>
              </div>
            );
          })}
        </div>
        {rows.length === 0 ? <p className="p-4 text-sm text-zinc-500">No turns.</p> : null}
      </div>
    </div>
  );
}
