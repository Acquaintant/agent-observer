/** Inspector (design.md §7): content, usage, request header and raw JSON of the selected item. */
import type { TextOrBlob, TurnDetail } from '@agent-observer/model';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { turnDetailQuery, useBlobText, useHeader } from '../api/client';
import { sessionHref } from '../router';
import { type Selection, useUi } from '../state/selection';
import { BlockView, FullText, RawView, UsageView } from './blocks';
import { CompactionDetail, ContextAtStep, HeaderDiffView } from './ContextView';
import { KV, NotRecorded, Pre, Section, ToolStatus } from './common';
import { duration, tokens, turnIdOf, when } from './format';
import { ExactContext, StepRawBody } from './RawBody';

/** Request-shaping settings worth surfacing (Codex turn_context: approval / sandbox policy). */
const PARAM_KEYS = [
  'effort',
  'summary',
  'approval_policy',
  'approvals_reviewer',
  'sandbox_policy',
  'file_system_sandbox_policy',
  'permission_profile',
  'collaboration_mode',
];

function paramText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && 'type' in v && Object.keys(v).length === 1)
    return String((v as { type: unknown }).type);
  return JSON.stringify(v);
}

function HeaderView({ hash }: { hash: string }) {
  const h = useHeader(hash);
  const [showSystem, setShowSystem] = useState(false);
  const system = useBlobText(h.data?.system?.hash, showSystem);
  if (!h.data) return <span className="text-xs text-zinc-400">loading…</span>;
  return (
    <div>
      <KV
        rows={[
          [
            'hash',
            <span key="h" className="font-mono text-xs">
              {hash.slice(0, 16)}
            </span>,
          ],
          ['model', h.data.model ?? '–'],
          ['system prompt', `~${tokens(h.data.systemTokensEst)} tok`],
          ['tools', `${h.data.toolNames.length} (~${tokens(h.data.toolsTokensEst)} tok)`],
          ['first seen', when(h.data.firstSeenAt)],
          ...PARAM_KEYS.filter((k) => h.data.params[k] !== undefined).map(
            (k) =>
              [
                k.replace(/_/g, ' '),
                <span key={k} className="font-mono text-xs">
                  {paramText(h.data.params[k])}
                </span>,
              ] as [string, ReactNode],
          ),
        ]}
      />
      <details className="mt-1 text-xs">
        <summary className="cursor-pointer text-zinc-500">tool names</summary>
        <div className="mt-1 flex flex-wrap gap-1 font-mono">
          {h.data.toolNames.map((n) => (
            <span key={n} className="rounded bg-zinc-100 px-1 dark:bg-zinc-800">
              {n}
            </span>
          ))}
        </div>
      </details>
      {h.data.system ? (
        <div className="mt-1">
          {!showSystem ? (
            <button
              type="button"
              className="text-xs text-sky-600"
              onClick={() => setShowSystem(true)}
            >
              show system prompt
            </button>
          ) : (
            <Pre>{system.data && !system.data.binary ? system.data.text : 'loading…'}</Pre>
          )}
        </div>
      ) : null}
    </div>
  );
}

interface ExtraCommand {
  command?: string[];
  cwd?: string;
  parsed?: string[];
  status?: string;
  exitCode?: number;
  durationMs?: number;
  output?: string;
  outputTruncated?: boolean;
}
interface ExtraChange {
  path: string;
  type?: string;
  diff?: string;
  content?: string;
  movePath?: string;
}
interface Extra {
  commands?: ExtraCommand[];
  changes?: ExtraChange[];
}

/** Commands run and files changed by a tool call (Codex exec / apply_patch; `ToolCall.extra`). */
function ExtraView({ extra }: { extra: TextOrBlob }) {
  const [load, setLoad] = useState(false);
  const blob = useBlobText(extra.blob?.hash, load);
  const text = extra.blob ? (blob.data && !blob.data.binary ? blob.data.text : null) : extra.text;
  if (text === null || text === undefined) {
    return (
      <button type="button" className="text-xs text-sky-600" onClick={() => setLoad(true)}>
        {blob.isFetching
          ? 'loading…'
          : `load commands and file changes (${extra.byteLen.toLocaleString()} bytes)`}
      </button>
    );
  }
  let x: Extra;
  try {
    x = JSON.parse(text) as Extra;
  } catch {
    return <Pre>{text}</Pre>;
  }
  return (
    <>
      {(x.commands ?? []).length > 0 ? (
        <Section title={`Commands (${x.commands?.length})`}>
          {(x.commands ?? []).map((c, i) => (
            <div key={`${i}:${c.command?.join(' ')}`} className="mb-2">
              <div className="flex flex-wrap gap-2 text-xs text-zinc-500">
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {(c.parsed?.join(' && ') || c.command?.join(' ')) ?? ''}
                </span>
                {c.exitCode !== undefined ? <span>exit {c.exitCode}</span> : null}
                {c.durationMs !== undefined ? <span>{duration(c.durationMs) || '0ms'}</span> : null}
                {c.status && c.status !== 'completed' ? <span>{c.status}</span> : null}
              </div>
              {c.output ? (
                <Pre>{`${c.output}${c.outputTruncated ? '\n… (truncated; full output in the tool result)' : ''}`}</Pre>
              ) : null}
            </div>
          ))}
        </Section>
      ) : null}
      {(x.changes ?? []).length > 0 ? (
        <Section title={`File changes (${x.changes?.length})`}>
          {(x.changes ?? []).map((c, i) => (
            <div key={`${i}:${c.path}`} className="mb-2">
              <div className="text-xs text-zinc-500">
                <span className="font-mono text-zinc-800 dark:text-zinc-200">{c.path}</span>{' '}
                {c.type ?? ''}
                {c.movePath ? ` → ${c.movePath}` : ''}
              </div>
              {c.diff || c.content ? <DiffText text={c.diff ?? c.content ?? ''} /> : null}
            </div>
          ))}
        </Section>
      ) : null}
    </>
  );
}

function DiffText({ text }: { text: string }) {
  return (
    <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
      {text.split('\n').map((l, i) => (
        <div
          key={i}
          className={
            l.startsWith('+') && !l.startsWith('+++')
              ? 'text-emerald-700 dark:text-emerald-400'
              : l.startsWith('-') && !l.startsWith('---')
                ? 'text-rose-700 dark:text-rose-400'
                : l.startsWith('@@')
                  ? 'text-sky-700 dark:text-sky-400'
                  : ''
          }
        >
          {l || ' '}
        </div>
      ))}
    </pre>
  );
}

function Body({ sel, d }: { sel: Selection; d: TurnDetail }) {
  if (sel.kind === 'turn') {
    const t = d.turn;
    const prompt = d.blocks.find((b) => b.seq === t.promptBlockSeq);
    return (
      <>
        <Section title={`Turn ${t.seq + 1}`}>
          <KV
            rows={[
              ['trigger', t.trigger],
              ['status', t.status],
              ['started', when(t.startedAt)],
              ['duration', duration(t.durationMs) || '–'],
              ['steps / tools', `${t.stepCount} / ${t.toolCallCount}`],
              ['hooks', String(d.hooks.length)],
            ]}
          />
        </Section>
        <Section title="Prompt">
          {prompt ? <BlockView b={prompt} /> : <Pre>{t.promptPreview ?? ''}</Pre>}
        </Section>
        <Section title="Usage">
          <UsageView u={t.usage} />
        </Section>
        {d.hooks.length > 0 ? (
          <Section title="Hooks">
            {d.hooks.map((h) => (
              <div key={h.seq} className="text-xs">
                <span className="font-mono">{h.event}</span> {h.decision ?? ''}{' '}
                {h.exitCode !== undefined ? `exit ${h.exitCode}` : ''}{' '}
                <span className="text-zinc-500">{h.preview?.slice(0, 120)}</span>
              </div>
            ))}
          </Section>
        ) : null}
        <RawView raw={t.raw} />
      </>
    );
  }
  if (sel.kind === 'step') {
    const s = d.steps.find((x) => x.seq === sel.stepSeq);
    if (!s) return <p className="text-sm text-zinc-500">Step not found.</p>;
    const blocks = d.blocks.filter((b) => b.stepSeq === s.seq);
    // Raw API bodies exist for Claude Code only (Codex exposes none; design.md §4.4).
    const claude = sel.sessionId.startsWith('claude:');
    return (
      <>
        <Section title={`Step ${s.seqInTurn + 1} (#${s.seq})`}>
          <KV
            rows={[
              ['model', s.model ?? '–'],
              [
                'request id',
                <span key="r" className="font-mono text-xs">
                  {s.nativeRequestId ?? '–'}
                </span>,
              ],
              ['stop reason', s.stopReason ?? '–'],
              ['ttft', s.ttftMs !== undefined ? duration(s.ttftMs) : '–'],
              ['context epoch', String(s.contextEpoch)],
              ['usage source', s.usageSource],
              ...(s.error ? ([['error', s.error]] as [string, string][]) : []),
            ]}
          />
        </Section>
        <Section title="Usage">
          <UsageView u={s.usage} context={s.contextTokens} />
        </Section>
        <Section title="Output">
          {blocks.length === 0 ? (
            <NotRecorded />
          ) : (
            blocks.map((b) => <BlockView key={b.seq} b={b} />)
          )}
        </Section>
        {s.requestHeaderHash ? (
          <Section title="Request header">
            <HeaderView hash={s.requestHeaderHash} />
          </Section>
        ) : null}
        <Section title="Context at this step">
          <ContextAtStep
            key={`${sel.sessionId}:${s.seq}`}
            sessionId={sel.sessionId}
            stepSeq={s.seq}
          />
          {claude ? <ExactContext sessionId={sel.sessionId} stepSeq={s.seq} /> : null}
        </Section>
        {claude ? (
          <StepRawBody
            key={`raw:${sel.sessionId}:${s.seq}`}
            sessionId={sel.sessionId}
            stepSeq={s.seq}
          />
        ) : null}
        <RawView raw={s.raw} />
      </>
    );
  }
  if (sel.kind === 'header') {
    return (
      <Section title={sel.from ? 'Request header change' : 'Request header'}>
        {sel.from ? <HeaderDiffView from={sel.from} to={sel.to} /> : <HeaderView hash={sel.to} />}
      </Section>
    );
  }
  if (sel.kind === 'tool') {
    const c = d.toolCalls.find((x) => x.nativeCallId === sel.callId);
    if (!c) return <p className="text-sm text-zinc-500">Tool call not found.</p>;
    const hooks = d.hooks.filter((h) => h.toolCallId === c.nativeCallId);
    return (
      <>
        <Section title={c.name}>
          <KV
            rows={[
              ['status', <ToolStatus key="s" status={c.status} />],
              ['kind', c.kind],
              [
                'call id',
                <span key="c" className="font-mono text-xs">
                  {c.nativeCallId}
                </span>,
              ],
              ['duration', duration(c.durationMs) || '–'],
              ...(c.exitCode !== undefined
                ? ([['exit code', String(c.exitCode)]] as [string, string][])
                : []),
              ...(c.subagentSessionId
                ? ([
                    [
                      'subagent',
                      <a key="a" className="text-sky-600" href={sessionHref(c.subagentSessionId)}>
                        {c.subagentSessionId.split('/').pop()}
                      </a>,
                    ],
                  ] as [string, ReactNode][])
                : []),
            ]}
          />
        </Section>
        <Section title="Input">
          {c.inputBlob ? (
            <FullText content={{ text: '', blob: c.inputBlob, byteLen: c.inputBlob.size }} />
          ) : (
            <Pre>{JSON.stringify(c.input, null, 2)}</Pre>
          )}
        </Section>
        <Section title="Output">
          {c.output ? <FullText content={c.output} /> : <NotRecorded />}
        </Section>
        {c.extra ? <ExtraView extra={c.extra} /> : null}
        {hooks.length > 0 ? (
          <Section title="Hooks">
            {hooks.map((h) => (
              <div key={h.seq} className="text-xs">
                <span className="font-mono">{h.event}</span> {h.decision ?? ''}{' '}
                {h.exitCode !== undefined ? `exit ${h.exitCode}` : ''} {duration(h.durationMs)}
              </div>
            ))}
          </Section>
        ) : null}
        <RawView raw={c.raw} label="Raw JSON (call)" />
        <RawView raw={c.resultRaw} label="Raw JSON (result)" />
      </>
    );
  }
  return (
    <CompactionDetail
      key={`${sel.sessionId}:${sel.seq}:${sel.tab ?? ''}`}
      sessionId={sel.sessionId}
      seq={sel.seq}
      {...(sel.tab ? { initialTab: sel.tab } : {})}
    />
  );
}

export function Inspector() {
  const sel = useUi((s) => s.selected);
  const id = sel ? turnIdOf(sel.sessionId, sel.turnSeq) : '';
  const q = useQuery({ ...turnDetailQuery(id, false), enabled: sel !== null });
  if (!sel) return <p className="p-4 text-sm text-zinc-500">Select a turn, step or tool call.</p>;
  if (!q.data)
    return (
      <p className="p-4 text-sm text-zinc-400">
        {q.error ? (q.error as Error).message : 'loading…'}
      </p>
    );
  return (
    <div className="h-full overflow-auto p-4">
      <Body sel={sel} d={q.data} />
    </div>
  );
}
