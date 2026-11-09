/**
 * Header controls for ingest (design.md §5.4 step 8, §7): the live indicator, the 实时 / 手动
 * switch and the 立即扫描 button with its progress and result; `IngestNotice` is the banner
 * below the header that says why a request was refused.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useIngestProgress, useScanNow, useSetIngestMode } from '../api/client';
import { useLiveConnected } from '../api/live';

const MODE_HINT =
  '实时：监视源目录，新内容自动导入（本进程持有写锁）。手动：不监视，点“立即扫描”或在另一个终端运行 agent-observer ingest --once 时才导入。' +
  '这里的切换只对这次运行有效，不会保存：下次启动仍按配置文件的 ingest.mode 和启动参数（serve --manual）。';

/**
 * Why a request was refused, or a job failed (the writer lock is held by pid N, …): shown in
 * full in a banner below the header (`IngestNotice`), not cut to fit into it.
 */
let notice: string | null = null;
const noticeListeners = new Set<() => void>();
function setNotice(text: string | null): void {
  if (notice === text) return;
  notice = text;
  for (const l of noticeListeners) l();
}

export function IngestNotice() {
  const text = useSyncExternalStore(
    (cb) => {
      noticeListeners.add(cb);
      return () => noticeListeners.delete(cb);
    },
    () => notice,
  );
  if (!text) return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-3 border-b border-rose-200 bg-rose-50 px-4 py-1 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200"
    >
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{text}</span>
      <button type="button" aria-label="关闭" className="shrink-0" onClick={() => setNotice(null)}>
        ×
      </button>
    </div>
  );
}

export function IngestControls() {
  const client = useQueryClient();
  const status = useIngestProgress().data;
  const connected = useLiveConnected();
  const scan = useScanNow();
  const setMode = useSetIngestMode();
  const mode = status?.ingestMode;
  const job = status?.job ?? null;
  const running = job?.state === 'running';
  const progress = status?.ingest?.progress;

  // A job that just finished changed the data: refresh what is on screen (also in manual mode
  // and while the event stream is down).
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) client.invalidateQueries();
    wasRunning.current = running;
  }, [running, client]);

  const error = scan.error ?? setMode.error;
  const failed =
    job?.state === 'error'
      ? `${job.kind === 'scan' ? '扫描' : '导入'}失败：${job.error ?? ''}`
      : null;
  const message = error?.message ?? failed;
  useEffect(() => {
    setNotice(message);
    return () => setNotice(null);
  }, [message]);

  if (!mode) return null;
  const manual = mode === 'manual';
  const busy = running || scan.isPending;
  const outcomes = job?.scan?.outcomes;
  const seg = (active: boolean) =>
    `px-1.5 py-0.5 ${active ? 'bg-zinc-200 font-medium dark:bg-zinc-700' : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`;
  return (
    <span className="flex items-center gap-2 text-xs">
      <span
        data-testid="live-indicator"
        className={manual ? 'text-zinc-500' : connected ? 'text-emerald-600' : 'text-zinc-400'}
        title={
          manual
            ? '手动模式：不监视源目录'
            : connected
              ? 'live updates over SSE'
              : 'event stream unavailable: refreshing every 5 s'
        }
      >
        {manual ? '手动' : connected ? '● live' : '○ polling'}
      </span>
      <fieldset
        aria-label="导入模式"
        title={MODE_HINT}
        className="inline-flex overflow-hidden rounded border border-zinc-300 dark:border-zinc-700"
      >
        {(['live', 'manual'] as const).map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={mode === m}
            disabled={setMode.isPending || mode === m}
            className={seg(mode === m)}
            onClick={() => {
              scan.reset();
              setMode.mutate(m);
            }}
          >
            {m === 'live' ? '实时' : '手动'}
          </button>
        ))}
      </fieldset>
      <button
        type="button"
        disabled={busy}
        title="现在扫描一遍所有源目录（和 agent-observer ingest --once 相同）"
        className="rounded border border-zinc-300 px-2 py-0.5 enabled:hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:enabled:hover:bg-zinc-800"
        onClick={() => {
          setMode.reset();
          scan.mutate();
        }}
      >
        {busy
          ? `${job?.kind === 'import' ? '导入中' : '扫描中'}${
              progress?.phase === 'scan' && progress.filesTotal > 0
                ? ` ${progress.filesDone}/${progress.filesTotal}`
                : ''
            }…`
          : '立即扫描'}
      </button>
      {!error && job && !running ? (
        <span role="status" className="text-zinc-500">
          {job.state === 'error'
            ? `${job.kind === 'scan' ? '扫描' : '导入'}失败`
            : job.scan && outcomes
              ? `已导入 ${(outcomes.ingested ?? 0) + (outcomes.rebuilt ?? 0)} · 未变 ${outcomes.unchanged ?? 0} · 错误 ${job.scan.errors.length}`
              : job.import
                ? `已导入 ${job.import.imported} · 未变 ${job.import.unchanged} · 跳过 ${job.import.skipped + job.import.duplicates} · 错误 ${job.import.errors}`
                : null}
        </span>
      ) : null}
    </span>
  );
}
