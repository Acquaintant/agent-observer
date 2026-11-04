/** Content block, full-text and raw-line views shared by the inspector and the compaction detail. */
import {
  type ContentBlock,
  decodeContentFlags,
  type RawRef,
  type TextOrBlob,
  type Usage,
} from '@agent-observer/model';
import { useState } from 'react';
import { useBlobText, useRaw } from '../api/client';
import { KV, NotRecorded, Pre, Section } from './common';
import { tokens } from './format';

export function FullText({ content }: { content: TextOrBlob }) {
  const [load, setLoad] = useState(false);
  const blob = useBlobText(content.blob?.hash, load);
  if (!content.blob) return <Pre>{content.text ?? ''}</Pre>;
  if (blob.data) {
    return <Pre>{blob.data.binary ? `(binary, ${blob.data.size} bytes)` : blob.data.text}</Pre>;
  }
  return (
    <div>
      <Pre>{`${content.text ?? ''}…`}</Pre>
      <button type="button" className="mt-1 text-xs text-sky-600" onClick={() => setLoad(true)}>
        {blob.isFetching ? 'loading…' : `load full content (${tokens(content.byteLen)} bytes)`}
      </button>
    </div>
  );
}

export function BlockView({ b }: { b: ContentBlock }) {
  const flags = decodeContentFlags(b.flags);
  return (
    <div className="mb-2">
      <div className="mb-0.5 text-xs text-zinc-500">
        {b.role} · {b.kind}
        {flags.length > 0 ? ` · ${flags.join(', ')}` : ''}
        {b.tokensEst !== undefined ? ` · ~${tokens(b.tokensEst)} tok` : ''}
      </div>
      {flags.includes('encrypted') && !b.content.text ? (
        <NotRecorded />
      ) : (
        <FullText content={b.content} />
      )}
    </div>
  );
}

export function UsageView({ u, context }: { u: Usage; context?: number | null }) {
  return (
    <KV
      rows={[
        ['input (uncached)', tokens(u.input)],
        ['cache read', tokens(u.cacheRead)],
        ['cache write', tokens(u.cacheWrite)],
        ['output', tokens(u.output)],
        ...(u.reasoning > 0 ? ([['reasoning', tokens(u.reasoning)]] as [string, string][]) : []),
        ...(context !== undefined ? ([['context', tokens(context)]] as [string, string][]) : []),
      ]}
    />
  );
}

export function RawView({ raw, label = 'Raw JSON' }: { raw: RawRef | undefined; label?: string }) {
  const [show, setShow] = useState(false);
  const q = useRaw(raw, show);
  if (!raw) return null;
  return (
    <Section title={label}>
      {!show ? (
        <button type="button" className="text-xs text-sky-600" onClick={() => setShow(true)}>
          show line {raw.line + 1} ({tokens(raw.len)} bytes)
        </button>
      ) : q.data ? (
        <Pre>
          {q.data.unparsable ? '(line is not valid JSON)' : JSON.stringify(q.data.json, null, 2)}
        </Pre>
      ) : (
        <span className="text-xs text-zinc-400">
          {q.error ? (q.error as Error).message : 'loading…'}
        </span>
      )}
    </Section>
  );
}
