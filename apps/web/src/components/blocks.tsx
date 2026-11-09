/** Content block, full-text and raw-line views shared by the inspector and the compaction detail. */
import {
  type ContentBlock,
  decodeContentFlags,
  type RawRef,
  type TextOrBlob,
  type Usage,
} from '@agent-observer/model';
import { useState } from 'react';
import { HttpError, useBlobText, useIngestProgress, useRaw } from '../api/client';
import { Encrypted, KV, Pre, Section } from './common';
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
        <Encrypted />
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

/**
 * Why a raw record cannot be shown (design.md §6). 409: the source file changed since the last
 * import, and the next scan brings the record back (in manual mode the reader has to ask for
 * that scan). Otherwise the server's reason (原始记录不可用: source deleted or pruned).
 */
function RawError({
  error,
  retrying,
  retry,
}: {
  error: Error;
  retrying: boolean;
  retry: () => void;
}) {
  const manual = useIngestProgress().data?.ingestMode === 'manual';
  const changed = error instanceof HttpError && error.status === 409;
  return (
    <span className="text-xs text-zinc-500" role="status">
      {error.message}
      {changed && manual ? '。现在是手动模式：点「立即扫描」' : ''}{' '}
      {changed ? (
        <button type="button" className="text-sky-600" disabled={retrying} onClick={retry}>
          {retrying ? '重试中…' : '重试'}
        </button>
      ) : null}
    </span>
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
      ) : q.error ? (
        <RawError error={q.error} retrying={q.isFetching} retry={() => q.refetch()} />
      ) : (
        <span className="text-xs text-zinc-400">loading…</span>
      )}
    </Section>
  );
}
