/**
 * Raw API bodies of Claude Code (design.md §4.4, §7): the request and response of a step, the
 * compaction call of a compaction, and the setup page. Everything shown here went through the
 * server's privacy filter.
 */
import {
  parseJsonExact,
  type RawBody,
  type RawBodyAbsence,
  type RawBodyPart,
} from '@agent-observer/model';
import { useState } from 'react';
import { useBlobText, useRawBodiesStatus, useRawBodyJson, useStepRawBody } from '../api/client';
import { KV, Pre, Section } from './common';

export function bytesLabel(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

/** Why there is nothing to show (design.md §7). */
export const ABSENT_TEXT: Record<RawBodyAbsence, string> = {
  not_captured:
    '未捕获：这次调用没有原始请求记录（调用发生在开启记录之前，或 Claude Code 没有为它写文件）。',
  expired:
    '已超过保留期限（retention.rawBodies.maxAgeDays），原始内容已自动清除，只保留由它得到的结构化信息。',
  file_removed: '索引里提到的文件在读取之前已经不在了（原始请求目录由你自己清理）。',
  pending:
    '等待文件写出：索引里已经有这次调用，但它的文件还没写完；写好后会自动读入（最多等 10 分钟）。',
  pruned: '这个会话已被清理（prune），原始请求随它的内容一起清除了。',
};

/** The few words of the collapsed line. */
const ABSENT_SHORT: Record<RawBodyAbsence, string> = {
  not_captured: '未捕获',
  expired: '已超过保留期限',
  file_removed: '文件已不在',
  pending: '等待文件写出',
  pruned: '会话已清理',
};

/** True once anything was ever captured: until then the session pages say nothing about bodies. */
function useCaptured(): boolean {
  return useRawBodiesStatus(false).data?.everCaptured === true;
}

function Part({ p, index }: { p: RawBodyPart; index: number }) {
  const [open, setOpen] = useState(false);
  const q = useBlobText(p.blob.hash, open);
  const label =
    p.kind === 'tool' ? (p.name ?? 'tool') : p.kind === 'message' ? (p.role ?? '?') : 'system';
  let text = q.data && !q.data.binary ? q.data.text : null;
  try {
    if (text !== null) text = JSON.stringify(parseJsonExact(text), null, 2);
  } catch {
    // shown as it is
  }
  return (
    <li>
      <button type="button" className="text-left text-sky-600" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} #{index + 1} {label} · {bytesLabel(p.bytes)}
      </button>
      {open ? <Pre>{text ?? (q.error ? (q.error as Error).message : 'loading…')}</Pre> : null}
    </li>
  );
}

function Parts({ title, parts }: { title: string; parts: RawBodyPart[] }) {
  const [open, setOpen] = useState(false);
  if (parts.length === 0) return null;
  const total = parts.reduce((n, p) => n + p.bytes, 0);
  return (
    <div className="mt-1 text-xs">
      <button type="button" className="text-left" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} {title}：{parts.length} 项 · {bytesLabel(total)}
      </button>
      {open ? (
        <ul className="ml-3">
          {parts.map((p, i) => (
            <Part key={`${p.kind}:${String(i)}`} p={p} index={i} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function WholeJson({
  base,
  which,
  query = '',
}: {
  base: string;
  which: 'request' | 'response';
  /** e.g. `?call=<request id>` for one call of a compaction. */
  query?: string;
}) {
  const [open, setOpen] = useState(false);
  const q = useRawBodyJson(base, `${which}${query}`, open);
  return (
    <div className="mt-1 text-xs">
      <button type="button" className="text-sky-600" onClick={() => setOpen(!open)}>
        {open ? '隐藏' : '显示'}原始 JSON
      </button>
      {open ? (
        <Pre>
          {q.data
            ? JSON.stringify(q.data.json, null, 2)
            : q.error
              ? (q.error as Error).message
              : 'loading…'}
        </Pre>
      ) : null}
    </div>
  );
}

/** The request of a captured call: parameters, then system / tools / messages by piece. */
export function RawRequestView({
  body,
  base,
  query = '',
}: {
  body: RawBody;
  base: string;
  query?: string;
}) {
  const r = body.request;
  if (!r) return null;
  const params = (r.params ?? {}) as Record<string, unknown>;
  const shown = Object.entries(params).filter(([k]) => k !== 'betas' && k !== 'model');
  const of = (kind: RawBodyPart['kind']) => r.parts.filter((p) => p.kind === kind);
  const betas = Array.isArray(params.betas) ? params.betas.length : 0;
  return (
    <>
      <KV
        rows={[
          ['size', bytesLabel(r.bytes)],
          ['query_source', body.querySource],
          ...(body.model ? ([['model', body.model]] as [string, string][]) : []),
          ...(body.thread
            ? ([
                [
                  'thread',
                  body.thread.type === 'continue'
                    ? 'continue（只发送新增的消息，前面的在同一 thread 里）'
                    : `${body.thread.type}（完整上下文）`,
                ],
              ] as [string, string][])
            : []),
          ...shown.map(([k, v]) => [k, JSON.stringify(v)] as [string, string]),
          ...(betas > 0 ? ([['betas', `${betas} 项`]] as [string, string][]) : []),
        ]}
      />
      <Parts title="system" parts={of('system')} />
      <Parts title="tools" parts={of('tool')} />
      <Parts title="messages" parts={of('message')} />
      <WholeJson base={base} which="request" query={query} />
    </>
  );
}

/**
 * 原始请求 / 原始响应 of one step (Claude Code only). Nothing at all, and no request, while
 * raw bodies were never captured (the setup page, linked from the header, is the way in); one
 * collapsed line when they are but this step has none.
 */
export function StepRawBody({ sessionId, stepSeq }: { sessionId: string; stepSeq: number }) {
  const captured = useCaptured();
  const q = useStepRawBody(sessionId, stepSeq, captured);
  const [why, setWhy] = useState(false);
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/steps/${stepSeq}/raw-body`;
  if (!captured) return null;
  if (!q.data) {
    return q.error ? (
      <p className="mt-2 text-xs text-zinc-400">原始请求：{(q.error as Error).message}</p>
    ) : null;
  }
  const { body, absent } = q.data;
  if (!body?.request && !body?.response) {
    const reason = absent ?? 'not_captured';
    return (
      <div className="mt-2 text-xs text-zinc-500" data-testid="raw-body-absent">
        <button type="button" className="text-left" onClick={() => setWhy(!why)}>
          {why ? '▾' : '▸'} 原始请求：无（{ABSENT_SHORT[reason]}）
        </button>
        {why ? <p className="ml-3 mt-1">{ABSENT_TEXT[reason]}</p> : null}
      </div>
    );
  }
  const gone = <p className="text-xs text-zinc-500">{ABSENT_TEXT[absent ?? 'file_removed']}</p>;
  return (
    <>
      <Section title="原始请求">
        {body.request ? <RawRequestView body={body} base={base} /> : gone}
      </Section>
      <Section title="原始响应">
        {body.response ? (
          <>
            <span className="text-xs text-zinc-500">{bytesLabel(body.response.bytes)}</span>
            <WholeJson base={base} which="response" />
          </>
        ) : (
          gone
        )}
      </Section>
    </>
  );
}

/**
 * Next to the estimate of "what the model saw": the counts taken from the request itself.
 * These are exact (what was sent), the estimate is reconstructed from the transcript.
 */
export function ExactContext({ sessionId, stepSeq }: { sessionId: string; stepSeq: number }) {
  const e = useStepRawBody(sessionId, stepSeq, useCaptured()).data?.body?.exact;
  if (!e) return null;
  return (
    <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300" data-testid="exact-context">
      精确（取自原始请求{e.complete ? '' : '，thread 中有一段没有捕获，数字偏小'}）：{e.messages}{' '}
      条消息 · {bytesLabel(e.messageBytes)}
      {e.priorResponseBytes > 0
        ? `（其中 ${bytesLabel(e.priorResponseBytes)} 是 thread 里此前各次响应的 content，按捕获到的响应计，是近似值：思考内容在记录里被抹掉了）`
        : ''}
      ，system {bytesLabel(e.systemBytes)}，{e.tools} 个工具定义 {bytesLabel(e.toolBytes)}
      。上面的 estimate / items 是按 transcript 估算的。
    </p>
  );
}

/**
 * The compaction calls: the real compaction prompt, and the summary as the model returned it
 * (the transcript's summary is Claude Code's wrapped version of that text). A compaction can
 * make more than one call; `body` is the one that produced the summary, `calls` all of them.
 */
export function CompactionRawBody({
  body,
  calls,
  compactionId,
}: {
  body: RawBody;
  calls: RawBody[];
  compactionId: string;
}) {
  const [open, setOpen] = useState(false);
  const prompt = useBlobText(body.prompt?.blob.hash, open);
  const base = `/api/compactions/${encodeURIComponent(compactionId)}/raw-body`;
  return (
    <>
      <Section title="Prompt（压缩提示词，取自原始请求）">
        {body.prompt ? (
          <>
            <Pre>
              {open && prompt.data && !prompt.data.binary ? prompt.data.text : body.prompt.preview}
            </Pre>
            {!open && body.prompt.bytes > body.prompt.preview.length ? (
              <button type="button" className="text-xs text-sky-600" onClick={() => setOpen(true)}>
                显示全文（{bytesLabel(body.prompt.bytes)}）
              </button>
            ) : null}
          </>
        ) : (
          <span className="text-xs text-zinc-500">
            {body.absent ? ABSENT_TEXT[body.absent] : '没有捕获到这次压缩调用的请求。'}
          </span>
        )}
      </Section>
      {calls.map((c, i) => {
        const query = `?call=${encodeURIComponent(c.requestId)}`;
        const title =
          calls.length > 1
            ? `压缩调用 ${i + 1} / ${calls.length}${c.summaryCall ? '（生成摘要的那一次）' : ''}`
            : `压缩调用（query_source = ${c.querySource}）`;
        return (
          <Section key={c.requestId} title={title}>
            {c.request ? <RawRequestView body={c} base={base} query={query} /> : null}
            {c.response ? (
              <div className="mt-2 text-xs">
                原始摘要响应（模型的原文；上面 transcript 里的 Summary 是 Claude Code 包装过的）·{' '}
                {bytesLabel(c.response.bytes)}
                <WholeJson base={base} which="response" query={query} />
              </div>
            ) : null}
            {c.absent ? (
              <p className="text-xs text-zinc-500" data-testid="compaction-call-absent">
                {ABSENT_TEXT[c.absent]}
              </p>
            ) : null}
          </Section>
        );
      })}
    </>
  );
}

/** The setup page (`#/raw-bodies`). */
export function RawBodiesPage() {
  const q = useRawBodiesStatus();
  const s = q.data;
  if (!s) {
    return (
      <p className="p-6 text-sm text-zinc-500">
        {q.error ? (q.error as Error).message : 'loading…'}
      </p>
    );
  }
  const arriving = s.indexLines > 0;
  return (
    <div className="mx-auto max-w-3xl overflow-auto p-6 text-sm">
      <h2 className="mb-2 text-base font-semibold">原始请求（可选，仅 Claude Code）</h2>
      <p className="mb-3 text-zinc-600 dark:text-zinc-300">
        Claude Code 可以把每次 API 调用的完整请求和响应写到一个目录里。agent-observer
        读这个目录，把它们挂到对应的步和压缩上：能看到真正发给模型的
        system、工具定义和消息，以及压缩时用的提示词。Codex 不提供请求内容，所以没有这一项。
      </p>
      <p className="mb-1" data-testid="raw-bodies-state">
        状态：
        {arriving
          ? `正在接收（已读 ${s.indexLines} 条索引）`
          : s.exists
            ? '目录存在，还没有内容'
            : '未开启（目录不存在）'}
      </p>
      <Section title="怎么开启">
        <p className="mb-1 text-xs text-zinc-500">
          agent-observer 不会替你设置，也不会修改 Claude Code 的任何配置。把下面这一行加到 shell
          配置文件（例如 ~/.zshrc），或者把第二行写进用户级的
          ~/.claude/settings.json（项目级和本地的 settings 里写了不生效），然后新开一个 Claude Code
          会话：
        </p>
        <Pre>{`${s.dir && !s.exists ? `mkdir -p ${s.dir}\n` : ''}${s.envLine}`}</Pre>
        <Pre>{s.settingsLine}</Pre>
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
          这个机制没有正式文档，可能随 Claude Code 版本变化；变了以后这里会显示读不懂的索引行数。
        </p>
      </Section>
      <Section title="目录">
        <KV
          rows={[
            ['路径', s.dir ?? '（Claude Code 来源已关闭）'],
            ['文件', `${s.files} 个，${bytesLabel(s.bytes)}`],
            ['没有索引的 body 文件', String(s.unindexed)],
          ]}
        />
        <p className="mt-1 text-xs text-zinc-500">
          agent-observer
          从不删除或修改这个目录里的文件；它会一直增长，由你自己清理。已经导入的内容保存在数据库里，删掉文件不影响查看。
        </p>
      </Section>
      <Section title="已导入">
        <KV
          rows={[
            ['已挂到步 / 压缩', String(s.bodies.linked)],
            ['没有对应的步（会话未导入，或标题生成等内部调用）', String(s.bodies.unlinked)],
            [
              s.maxAgeDays > 0 ? `超过保留期限（${s.maxAgeDays} 天），内容已清除` : '内容已清除',
              String(s.bodies.expired),
            ],
            ['随被清理（prune）的会话一起清除', String(s.bodies.pruned)],
            ['文件已不在', String(s.bodies.missing)],
            ['等待文件写完', String(s.bodies.pending)],
            ['读不懂的索引行', String(s.badLines)],
            ['占用数据库', bytesLabel(s.storedBytes)],
            ['最新一条', s.lastAt ? new Date(s.lastAt).toLocaleString() : '–'],
            [
              '上次自动清除',
              s.lastExpiry
                ? `${new Date(s.lastExpiry.at).toLocaleString()}（${s.lastExpiry.bodies} 次调用）`
                : '还没有',
            ],
          ]}
        />
        <p className="mt-1 text-xs text-zinc-500" data-testid="raw-bodies-retention">
          {s.maxAgeDays > 0
            ? `数据库里的原始内容保留 ${s.maxAgeDays} 天（retention.rawBodies.maxAgeDays，设为 0 表示永久保留）。到期后自动清除——每次扫描结束时检查，不需要运行 prune，也和 retention.auto 无关——只留下结构化信息（例如压缩提示词）。`
            : '数据库里的原始内容永久保留（retention.rawBodies.maxAgeDays 为 0）。'}
          被清除的只是数据库里的内容，上面那个目录里的文件不受影响。把期限改大并不会让已经清除的内容自己回来：文件还在的话，运行{' '}
          <code>agent-observer rebuild --raw-bodies</code> 把仍在期限内的重新读入。
        </p>
      </Section>
    </div>
  );
}
