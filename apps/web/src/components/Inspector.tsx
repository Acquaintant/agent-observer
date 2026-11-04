/** Inspector (design.md §7): content, usage, request header and raw JSON of the selected item. */
import type { TurnDetail } from '@agent-observer/model';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { turnDetailQuery, useBlobText, useHeader } from '../api/client';
import { sessionHref } from '../router';
import { type Selection, useUi } from '../state/selection';
import { BlockView, FullText, RawView, UsageView } from './blocks';
import { CompactionDetail, ContextAtStep, HeaderDiffView } from './ContextView';
import { KV, NotRecorded, Pre, Section, ToolStatus } from './common';
import { duration, tokens, turnIdOf, when } from './format';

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
        </Section>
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
    <CompactionDetail key={`${sel.sessionId}:${sel.seq}`} sessionId={sel.sessionId} seq={sel.seq} />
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
