import type { ReactNode } from 'react';

const STATUS_STYLE: Record<string, string> = {
  live: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  idle: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  ended: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
  source_missing: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300',
  pruned: 'bg-zinc-200 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-500',
  ok: 'text-emerald-600',
  error: 'text-rose-600',
  denied: 'text-amber-600',
  interrupted: 'text-amber-600',
  pending: 'text-zinc-400',
};

const STATUS_LABEL: Record<string, string> = {
  source_missing: 'source deleted',
  ok: '✓',
  error: '✗',
  denied: '⊘',
  interrupted: '⏹',
  pending: '…',
};

export function Badge({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] leading-none ${className}`}
    >
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge className={STATUS_STYLE[status] ?? ''}>{STATUS_LABEL[status] ?? status}</Badge>;
}

export function ToolStatus({ status }: { status: string }) {
  return (
    <span className={`font-mono text-xs ${STATUS_STYLE[status] ?? ''}`} title={status}>
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function AgentTag({ agent }: { agent: string }) {
  return (
    <Badge className="bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300">
      {agent === 'claude-code' ? 'Claude Code' : agent === 'codex' ? 'Codex' : agent}
    </Badge>
  );
}

export function NotRecorded() {
  return <span className="text-xs italic text-zinc-400">not recorded</span>;
}

/** Content the agent only kept encrypted (Codex reasoning, compaction summaries; design.md §7). */
export const ENCRYPTED_LABEL = '加密，未记录';

export function Encrypted() {
  return (
    <span className="text-xs italic text-zinc-400" title="only encrypted_content was recorded">
      {ENCRYPTED_LABEL}
    </span>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-4">
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
      {children}
    </section>
  );
}

export function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-zinc-500">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Pre({ children }: { children: ReactNode }) {
  return (
    <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded bg-zinc-50 p-2 text-xs dark:bg-zinc-900">
      {children}
    </pre>
  );
}
