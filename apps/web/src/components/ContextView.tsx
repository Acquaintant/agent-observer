/**
 * Context-window views (design.md §7): the item list of a ContextSnapshot (used for "context at
 * step N" and both sides of a compaction), the four-tab compaction detail and the header diff.
 */
import {
  type ContentBlock,
  type ContextItem,
  type ContextSnapshot,
  compactionId,
  type CompactionDetail as Detail,
  decodeContentFlags,
} from '@agent-observer/model';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  useBlobText,
  useCompaction,
  useContextAt,
  useCurve,
  useHeaderDiff,
  useSessionTree,
} from '../api/client';
import { jumpToStep, jumpToTurn, useUi } from '../state/selection';
import { BlockView, RawView } from './blocks';
import { Badge, ENCRYPTED_LABEL, KV, NotRecorded, Section } from './common';
import { stepLabel, stepNumbers } from './curve-geometry';
import { duration, tokens, when } from './format';
import { diffLines, systemLines } from './line-diff';
import { CompactionRawBody } from './RawBody';

const KIND_STYLE: Record<string, string> = {
  summary: 'bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-900/40 dark:text-fuchsia-300',
  kept: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  tool_use: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300',
  tool_result: 'bg-sky-50 text-sky-700 dark:bg-sky-950 dark:text-sky-300',
};

function preview(b: ContentBlock | undefined): string {
  if (!b) return '';
  if (decodeContentFlags(b.flags).includes('encrypted') && !b.content.text) return ENCRYPTED_LABEL;
  return (b.content.text ?? '').replace(/\s+/g, ' ').slice(0, 140);
}

type StepNumbers = ReturnType<typeof stepNumbers>;

/** Per-turn step numbers of a session (as the ledger shows them), from its curve. */
function useStepNumbers(sessionId: string): StepNumbers {
  const curve = useCurve(sessionId);
  return useMemo(() => stepNumbers(curve.data?.points ?? []), [curve.data?.points]);
}

/**
 * Link to where an item's content appeared in the ledger: its step, or for a tool result the
 * step of its tool call (`stepOf`), else its turn.
 */
function JumpLink({
  sessionId,
  block,
  stepSeq,
  numbers,
}: {
  sessionId: string;
  block: ContentBlock | undefined;
  stepSeq: number | undefined;
  numbers: StepNumbers;
}) {
  const t = stepSeq !== undefined ? numbers.get(stepSeq)?.turnSeq : block?.turnSeq;
  if (t === undefined) return null;
  return (
    <button
      type="button"
      className="shrink-0 text-xs text-sky-600 hover:underline"
      onClick={() =>
        stepSeq !== undefined ? jumpToStep(sessionId, t, stepSeq) : jumpToTurn(sessionId, t)
      }
    >
      {stepSeq !== undefined ? stepLabel(numbers, stepSeq) : `turn ${t + 1}`} ↗
    </button>
  );
}

function ItemRow({
  item,
  block,
  sessionId,
  highlight,
  stepSeq,
  numbers,
}: {
  item: ContextItem;
  block: ContentBlock | undefined;
  sessionId: string;
  highlight?: boolean;
  stepSeq: number | undefined;
  numbers: StepNumbers;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li
      className={`border-b border-zinc-100 py-0.5 dark:border-zinc-900 ${highlight ? 'bg-emerald-50 dark:bg-emerald-950/40' : ''}`}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className="w-3 text-zinc-400"
          aria-expanded={open}
          aria-label={open ? 'collapse item' : 'expand item'}
          onClick={() => setOpen(!open)}
          disabled={!block}
        >
          {block ? (open ? '▾' : '▸') : ''}
        </button>
        <span className="w-10 shrink-0 tabular-nums text-zinc-400">#{item.seq}</span>
        <Badge className={KIND_STYLE[item.kind] ?? 'bg-zinc-100 dark:bg-zinc-800'}>
          {item.kind}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-300">
          {preview(block)}
        </span>
        <span className="shrink-0 tabular-nums text-zinc-500">~{tokens(item.tokensEst ?? 0)}</span>
        <JumpLink sessionId={sessionId} block={block} stepSeq={stepSeq} numbers={numbers} />
      </div>
      {open && block ? (
        <div className="py-1 pl-14">
          <BlockView b={block} />
        </div>
      ) : null}
    </li>
  );
}

/**
 * Token summary of a snapshot: estimate (header + items), the reported size and what the estimate
 * does not account for (`unattributed`: per-message overhead, tokenizer error, edits the API made).
 */
function SnapshotTotals({ snap, pending }: { snap: ContextSnapshot; pending?: boolean }) {
  const numbers = useStepNumbers(snap.sessionId);
  const items = snap.tokensEst - snap.headerTokensEst;
  const r = snap.reportedTokens;
  return (
    <KV
      rows={[
        [
          'request',
          pending
            ? 'next request (not sent yet)'
            : snap.stepSeq >= 0
              ? stepLabel(numbers, snap.stepSeq)
              : '–',
        ],
        ['epoch', String(snap.epoch)],
        ['items', String(snap.items.length)],
        [
          'estimate',
          `~${tokens(snap.tokensEst)} (header ~${tokens(snap.headerTokensEst)} + items ~${tokens(items)})`,
        ],
        ['reported', r !== null ? tokens(r) : '—'],
        [
          'unattributed',
          r !== null
            ? `${r - snap.tokensEst < 0 ? '−' : ''}${tokens(Math.abs(r - snap.tokensEst))} (reported − estimate)`
            : '—',
        ],
      ]}
    />
  );
}

const LIST_LIMIT = 400;

export function ItemList({
  snap,
  items = snap.items,
  highlight,
}: {
  snap: ContextSnapshot;
  items?: ContextItem[];
  highlight?: (i: ContextItem) => boolean;
}) {
  const [all, setAll] = useState(false);
  const numbers = useStepNumbers(snap.sessionId);
  const blocks = useMemo(() => new Map(snap.blocks.map((b) => [b.seq, b])), [snap.blocks]);
  // Tool results link to the step of their tool call.
  const callStep = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of snap.items) {
      const b = i.blockSeq !== undefined ? blocks.get(i.blockSeq) : undefined;
      if (i.kind === 'tool_use' && i.toolCallId && b?.stepSeq !== undefined)
        m.set(i.toolCallId, b.stepSeq);
    }
    return m;
  }, [snap.items, blocks]);
  const shown = all ? items : items.slice(0, LIST_LIMIT);
  if (items.length === 0) return <p className="text-xs text-zinc-500">No items.</p>;
  return (
    <>
      <ul className="text-sm">
        {shown.map((i) => {
          const block = i.blockSeq !== undefined ? blocks.get(i.blockSeq) : undefined;
          return (
            <ItemRow
              key={i.seq}
              item={i}
              block={block}
              sessionId={snap.sessionId}
              highlight={highlight?.(i) ?? false}
              stepSeq={block?.stepSeq ?? (i.toolCallId ? callStep.get(i.toolCallId) : undefined)}
              numbers={numbers}
            />
          );
        })}
      </ul>
      {shown.length < items.length ? (
        <button type="button" className="mt-1 text-xs text-sky-600" onClick={() => setAll(true)}>
          show all {items.length} items
        </button>
      ) : null}
    </>
  );
}

/** "Context at step N" (step inspector). */
export function ContextAtStep({ sessionId, stepSeq }: { sessionId: string; stepSeq: number }) {
  const [show, setShow] = useState(false);
  const numbers = useStepNumbers(sessionId);
  const q = useContextAt(sessionId, show ? stepSeq : undefined);
  if (!show)
    return (
      <button type="button" className="text-xs text-sky-600" onClick={() => setShow(true)}>
        show what the model saw at {stepLabel(numbers, stepSeq)}
      </button>
    );
  if (!q.data)
    return (
      <span className="text-xs text-zinc-400">
        {q.error ? (q.error as Error).message : 'loading…'}
      </span>
    );
  return (
    <div>
      <SnapshotTotals snap={q.data} />
      <div className="mt-2">
        <ItemList snap={q.data} />
      </div>
    </div>
  );
}

type Tab = 'trigger' | 'shadowed' | 'summary' | 'compare';
const TABS: [Tab, string][] = [
  ['trigger', '触发'],
  ['shadowed', '被压掉的内容'],
  ['summary', '摘要'],
  ['compare', '前后对比'],
];

const MISSING_LABEL: Record<string, string> = {
  prompt: 'compaction prompt',
  summary: 'summary text',
  rawOutput: 'raw model output',
  callUsage: 'usage of the compaction call',
  tokens: 'pre / post token counts',
};

function TriggerTab({ d }: { d: Detail }) {
  const k = d.compaction;
  const tree = useSessionTree(k.sessionId);
  const ctxWindow = tree.data?.find((n) => n.session.id === k.sessionId)?.session.stats
    .contextWindow;
  return (
    <>
      <KV
        rows={[
          ['trigger', k.trigger],
          ['at', when(k.at)],
          ['duration', duration(k.durationMs) || '–'],
          ['tokens', `${tokens(k.preTokens)} → ${tokens(k.postTokens)}`],
          [
            'reduction',
            k.preTokens !== undefined && k.postTokens !== undefined
              ? `−${tokens(k.preTokens - k.postTokens)} (${Math.round((1 - k.postTokens / Math.max(1, k.preTokens)) * 100)}%)`
              : '–',
          ],
          [
            'of context window',
            ctxWindow && k.preTokens !== undefined
              ? `${Math.round((k.preTokens / ctxWindow) * 100)}% of ${tokens(ctxWindow)}`
              : '–',
          ],
          ['epoch', `${k.epochBefore} → ${k.epochAfter}`],
          ['after step', k.afterStepSeq !== undefined ? String(k.afterStepSeq) : '–'],
          ['before step', k.beforeStepSeq !== undefined ? String(k.beforeStepSeq) : 'none yet'],
          ['shadowed items', String(d.shadowedItems.length)],
          ['kept items', `${d.keptItems.length} (${k.keptRefs.length} refs)`],
          ...(k.callUsage
            ? ([
                [
                  'call usage',
                  `${tokens(k.callUsage.input)} in · ${tokens(k.callUsage.output)} out`,
                ],
              ] as [string, ReactNode][])
            : []),
        ]}
      />
      <Section title="Not recorded">
        {k.missing.length === 0 ? (
          <span className="text-xs text-zinc-500">–</span>
        ) : (
          <ul className="text-xs text-zinc-500">
            {k.missing.map((m) => (
              <li key={m}>
                {MISSING_LABEL[m] ?? m}:{' '}
                {m === 'summary' &&
                d.summary &&
                decodeContentFlags(d.summary.flags).includes('encrypted')
                  ? ENCRYPTED_LABEL
                  : k.sessionId.startsWith('codex:')
                    ? '未记录（Codex 不提供）'
                    : '未记录（开启“原始请求”后可记录）'}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <RawView raw={k.raw} />
    </>
  );
}

function ShadowedTab({ d }: { d: Detail }) {
  const k = d.compaction;
  const shade = useUi((s) => s.shade);
  const setShade = useUi((s) => s.setShade);
  const on = shade?.sessionId === k.sessionId && shade.epoch === k.epochBefore;
  const est = d.shadowedItems.reduce((n, i) => n + (i.tokensEst ?? 0), 0);
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-zinc-500">
        <span>
          {d.shadowedItems.length} items (~{tokens(est)} tok)
          {k.shadowed ? `, items #${k.shadowed.fromItemSeq}–#${k.shadowed.toItemSeq}` : ''}
        </span>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={on}
            onChange={() => setShade(on ? null : { sessionId: k.sessionId, epoch: k.epochBefore })}
          />
          dim these steps in the ledger
        </label>
      </div>
      <ItemList snap={d.before} items={d.shadowedItems} />
    </>
  );
}

function SummaryTab({ d }: { d: Detail }) {
  const k = d.compaction;
  return (
    <>
      {d.rawBody ? (
        <CompactionRawBody
          body={d.rawBody}
          calls={d.rawCalls ?? [d.rawBody]}
          compactionId={`${k.sessionId}#k${k.seq}`}
        />
      ) : (
        <Section title="Prompt">
          <span className="text-xs italic text-zinc-400">
            {k.sessionId.startsWith('codex:')
              ? '未记录（Codex 不提供请求内容）'
              : '未记录（开启“原始请求”后，新的压缩会记录提示词）'}
          </span>
        </Section>
      )}
      <Section title="Summary">{d.summary ? <BlockView b={d.summary} /> : <NotRecorded />}</Section>
    </>
  );
}

function CompareTab({ d }: { d: Detail }) {
  const kept = new Set(d.keptItems.map((i) => i.blockSeq));
  const delta = d.after.tokensEst - d.before.tokensEst;
  const reported =
    d.before.reportedTokens !== null && d.after.reportedTokens !== null
      ? d.after.reportedTokens - d.before.reportedTokens
      : null;
  return (
    <>
      <p className="mb-2 text-xs text-zinc-500">
        estimate {tokens(d.before.tokensEst)} → {tokens(d.after.tokensEst)} (
        {delta <= 0 ? '−' : '+'}
        {tokens(Math.abs(delta))})
        {reported !== null
          ? ` · reported ${tokens(d.before.reportedTokens)} → ${tokens(d.after.reportedTokens)} (${reported <= 0 ? '−' : '+'}${tokens(Math.abs(reported))})`
          : ''}
        {d.before.reportedTokens !== null
          ? ` · unattributed before ${tokens(d.before.reportedTokens - d.before.tokensEst)}`
          : ''}
        {d.after.reportedTokens !== null
          ? ` · after ${tokens(d.after.reportedTokens - d.after.tokensEst)}`
          : ''}
        {' · '}
        <span className="rounded bg-emerald-50 px-1 dark:bg-emerald-950/40">kept</span> items are
        carried over verbatim
      </p>
      {d.after.items.length === 0 ? (
        <p className="mb-2 text-xs text-amber-700 dark:text-amber-300">
          没有请求看到这个 epoch
          {d.compaction.beforeStepSeq !== undefined
            ? ': another compaction replaced this context before any request was sent; see the next compaction for what the model saw.'
            : '.'}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-3">
        <div className="min-w-0">
          <h4 className="mb-1 text-xs font-semibold text-zinc-500">Before</h4>
          <SnapshotTotals snap={d.before} />
          <div className="mt-2">
            <ItemList snap={d.before} highlight={(i) => kept.has(i.blockSeq)} />
          </div>
        </div>
        <div className="min-w-0">
          <h4 className="mb-1 text-xs font-semibold text-zinc-500">After</h4>
          <SnapshotTotals snap={d.after} pending={d.compaction.beforeStepSeq === undefined} />
          <div className="mt-2">
            <ItemList snap={d.after} highlight={(i) => i.kind === 'kept'} />
          </div>
        </div>
      </div>
    </>
  );
}

/** The four-tab compaction detail. */
export function CompactionDetail({
  sessionId,
  seq,
  initialTab,
  visible = true,
}: {
  sessionId: string;
  seq: number;
  /** The tab to open on (default 触发). */
  initialTab?: Tab;
  /** False while mounted on a hidden page tab: the ledger must not stay dimmed for it. */
  visible?: boolean;
}) {
  const q = useCompaction(compactionId(sessionId as never, seq));
  const [tab, setTab] = useState<Tab>(initialTab ?? 'trigger');
  const tabId = (t: Tab) => `k${seq}-tab-${t}`;
  const panelId = `k${seq}-panel`;
  const onTabKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const i = TABS.findIndex(([t]) => t === tab);
    const n =
      e.key === 'ArrowRight'
        ? (i + 1) % TABS.length
        : e.key === 'ArrowLeft'
          ? (i + TABS.length - 1) % TABS.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? TABS.length - 1
              : -1;
    if (n < 0) return;
    e.preventDefault();
    const next = TABS[n]?.[0] ?? 'trigger';
    setTab(next);
    document.getElementById(tabId(next))?.focus();
  };
  const setShade = useUi((s) => s.setShade);
  // Shadowed steps are dimmed while the detail is open.
  useEffect(() => {
    const k = q.data?.compaction;
    if (k && visible) setShade({ sessionId: k.sessionId, epoch: k.epochBefore });
    return () => setShade(null);
  }, [q.data?.compaction, setShade, visible]);
  if (!q.data)
    return (
      <p className="text-sm text-zinc-400">{q.error ? (q.error as Error).message : 'loading…'}</p>
    );
  const d = q.data;
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold text-fuchsia-700 dark:text-fuchsia-300">
        ◆ Compaction {d.compaction.seq + 1}: {tokens(d.compaction.preTokens)} →{' '}
        {tokens(d.compaction.postTokens)}
      </h3>
      <div
        role="tablist"
        className="mb-3 flex gap-1 border-b border-zinc-200 text-sm dark:border-zinc-800"
      >
        {TABS.map(([t, label]) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={tabId(t)}
            aria-selected={tab === t}
            aria-controls={panelId}
            tabIndex={tab === t ? 0 : -1}
            onKeyDown={onTabKey}
            className={`px-2 py-1 ${tab === t ? 'border-b-2 border-fuchsia-500 font-medium' : 'text-zinc-500'}`}
            onClick={() => setTab(t)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(tab)}>
        {tab === 'trigger' ? <TriggerTab d={d} /> : null}
        {tab === 'shadowed' ? <ShadowedTab d={d} /> : null}
        {tab === 'summary' ? <SummaryTab d={d} /> : null}
        {tab === 'compare' ? <CompareTab d={d} /> : null}
      </div>
    </div>
  );
}

/** Request header change: tools added / removed / changed, parameters and a system-prompt diff. */
export function HeaderDiffView({ from, to }: { from: string; to: string }) {
  const q = useHeaderDiff(from, to);
  const [showSystem, setShowSystem] = useState(false);
  const sa = useBlobText(q.data?.a.system?.hash, showSystem);
  const sb = useBlobText(q.data?.b.system?.hash, showSystem);
  const lines = useMemo(
    () =>
      sa.data && sb.data && !sa.data.binary && !sb.data.binary
        ? diffLines(systemLines(sa.data.text), systemLines(sb.data.text))
        : null,
    [sa.data, sb.data],
  );
  if (!q.data)
    return (
      <p className="text-sm text-zinc-400">{q.error ? (q.error as Error).message : 'loading…'}</p>
    );
  const d = q.data;
  const names = (label: string, xs: string[], cls: string) =>
    xs.length > 0 ? (
      <div className="text-xs">
        <span className="text-zinc-500">{label}: </span>
        {xs.map((n) => (
          <span key={n} className={`mr-1 rounded px-1 font-mono ${cls}`}>
            {n}
          </span>
        ))}
      </div>
    ) : null;
  return (
    <div>
      <KV
        rows={[
          [
            'from',
            <span key="a" className="font-mono text-xs">
              {from.slice(0, 16)}
            </span>,
          ],
          [
            'to',
            <span key="b" className="font-mono text-xs">
              {to.slice(0, 16)}
            </span>,
          ],
          [
            'model',
            d.a.model === d.b.model
              ? (d.b.model ?? '–')
              : `${d.a.model ?? '–'} → ${d.b.model ?? '–'}`,
          ],
          [
            'system prompt',
            d.systemChanged
              ? `changed (~${tokens(d.a.systemTokensEst)} → ~${tokens(d.b.systemTokensEst)} tok)`
              : 'unchanged',
          ],
          [
            'tools',
            d.a.toolNames.length === 0 && d.b.toolNames.length > 0
              ? `earlier tools not recorded → ${d.b.toolNames.length} (~${tokens(d.b.toolsTokensEst)} tok)`
              : `${d.a.toolNames.length} → ${d.b.toolNames.length} (~${tokens(d.a.toolsTokensEst)} → ~${tokens(d.b.toolsTokensEst)} tok)`,
          ],
          ['parameters', d.paramsChanged.length > 0 ? d.paramsChanged.join(', ') : 'unchanged'],
        ]}
      />
      <div className="mt-2 space-y-1">
        {names('added', d.toolsAdded, 'bg-emerald-100 dark:bg-emerald-900/40')}
        {names('removed', d.toolsRemoved, 'bg-rose-100 line-through dark:bg-rose-900/40')}
        {names('definition changed', d.toolsChanged, 'bg-amber-100 dark:bg-amber-900/40')}
      </div>
      {d.systemChanged && d.a.system && d.b.system ? (
        <div className="mt-2">
          {!showSystem ? (
            <button
              type="button"
              className="text-xs text-sky-600"
              onClick={() => setShowSystem(true)}
            >
              show system prompt diff
            </button>
          ) : lines ? (
            <pre className="max-h-96 overflow-auto rounded bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
              {lines
                .filter(
                  (l, i, all) =>
                    l.op !== 'same' || all[i - 1]?.op !== 'same' || all[i + 1]?.op !== 'same',
                )
                .map((l, i) => (
                  <div
                    key={i}
                    className={
                      l.op === 'add'
                        ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                        : l.op === 'del'
                          ? 'bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                          : 'text-zinc-500'
                    }
                  >
                    {l.op === 'add' ? '+ ' : l.op === 'del' ? '- ' : '  '}
                    {l.text}
                  </div>
                ))}
            </pre>
          ) : (
            <span className="text-xs text-zinc-400">loading…</span>
          )}
        </div>
      ) : null}
    </div>
  );
}
