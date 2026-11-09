// @vitest-environment happy-dom
import type { RawBody } from '@agent-observer/model';
import { afterEach, describe, expect, it } from 'vitest';
import { compaction, SID, summary, tree } from '../testing/data';
import { byText, click, type Rendered, render } from '../testing/dom';
import { CompactionDetail } from './ContextView';

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

const routes = (window: number | null) => ({
  [`/api/compactions/${encodeURIComponent(`${SID}#k0`)}`]: compaction,
  [`/api/sessions/${encodeURIComponent(SID)}/tree`]:
    window === null
      ? [{ session: summary({ stats: { ...summary().stats, contextWindow: null } }) }]
      : tree,
});

function tab(root: HTMLElement, label: string): HTMLElement {
  const t = byText(root, '[role="tab"]', label)[0];
  if (!t) throw new Error(`no tab ${label}`);
  return t as HTMLElement;
}

describe('CompactionDetail (DOM)', () => {
  it('shows the four tabs with trigger, shadowed content, summary and comparison', async () => {
    r = await render(<CompactionDetail sessionId={SID} seq={0} />, routes(200_000));
    const c = r.container;
    if (r.requests.every((x) => !x.startsWith('/api/compactions/')))
      throw new Error(`unexpected requests ${r.requests.join(', ')}`);
    expect(c.querySelector('h3')?.textContent).toMatch(/Compaction 1: 160k → 12k/);
    expect([...c.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual([
      '触发',
      '被压掉的内容',
      '摘要',
      '前后对比',
    ]);
    // 触发: trigger, duration, share of the context window
    const panel = () => c.querySelector('[role="tabpanel"]')?.textContent ?? '';
    expect(panel()).toContain('auto');
    expect(panel()).toContain('80% of 200k');
    await click(tab(c, '被压掉的内容'));
    expect(panel()).toContain('please refactor the parser');
    await click(tab(c, '摘要'));
    expect(panel()).toContain('未记录（开启“原始请求”后，新的压缩会记录提示词）');
    expect(panel()).toContain('Summary: the parser was refactored');
    await click(tab(c, '前后对比'));
    expect(panel()).toMatch(/estimate 2\.0k → 1\.0k \(−1\.0k\)/);
    expect(tab(c, '前后对比').getAttribute('aria-selected')).toBe('true');
  });

  it('摘要 shows the real compaction prompt and the raw summary when the call was captured', async () => {
    const hash = 'a'.repeat(64);
    const rawBody: RawBody = {
      requestId: 'req_1',
      querySource: 'compact',
      at: 1,
      prompt: {
        bytes: 2400,
        blob: { hash, size: 2400, mediaType: 'text/plain' },
        preview: 'Your task is to create a detailed summary',
      },
      response: {
        bytes: 4096,
        blob: { hash: 'b'.repeat(64), size: 4096, mediaType: 'application/json' },
      },
    };
    const k = `/api/compactions/${encodeURIComponent(`${SID}#k0`)}`;
    r = await render(<CompactionDetail sessionId={SID} seq={0} />, {
      ...routes(200_000),
      [k]: {
        ...compaction,
        compaction: { ...compaction.compaction, missing: [] },
        rawBody,
      },
      [`${k}/raw-body/response`]: { json: { content: [{ type: 'text', text: 'RAW SUMMARY' }] } },
    });
    const c = r.container;
    await click(tab(c, '摘要'));
    const panel = () => c.querySelector('[role="tabpanel"]')?.textContent ?? '';
    expect(panel()).toContain('Your task is to create a detailed summary');
    expect(panel()).toContain('显示全文（2.3 KiB）');
    expect(panel()).toContain('query_source = compact');
    expect(panel()).toContain(
      '原始摘要响应（模型的原文；上面 transcript 里的 Summary 是 Claude Code 包装过的）· 4.0 KiB',
    );
    expect(panel()).not.toContain('未记录');
    await click(byText(c, 'button', '显示原始 JSON')[0]);
    expect(panel()).toContain('RAW SUMMARY');
    expect(r.requests).toContain(`${k}/raw-body/response?call=req_1`);
    // A compaction that made two calls: both are shown, the one that gave the summary is
    // marked, and the prompt is that call's. One whose content is gone says why (not an
    // empty section). Opened from a search hit in the prompt, the detail starts on 摘要.
    r.unmount();
    r = await render(<CompactionDetail sessionId={SID} seq={0} initialTab="summary" />, {
      ...routes(200_000),
      [k]: {
        ...compaction,
        rawBody: { ...rawBody, summaryCall: true },
        rawCalls: [
          { ...rawBody, summaryCall: true },
          {
            requestId: 'req_2',
            querySource: 'compact',
            at: 2,
            summaryCall: false,
            absent: 'expired',
          },
        ],
      },
    });
    expect(tab(r.container, '摘要').getAttribute('aria-selected')).toBe('true');
    const two = r.container.querySelector('[role="tabpanel"]');
    expect([...(two?.querySelectorAll('h3') ?? [])].map((h) => h.textContent).slice(0, 3)).toEqual([
      'Prompt（压缩提示词，取自原始请求）',
      '压缩调用 1 / 2（生成摘要的那一次）',
      '压缩调用 2 / 2',
    ]);
    expect(two?.querySelector('[data-testid="compaction-call-absent"]')?.textContent).toContain(
      '已超过保留期限（retention.rawBodies.maxAgeDays），原始内容已自动清除',
    );
    // The only call expired before it was read (no prompt kept): the reason, not a blank.
    r.unmount();
    const gone: RawBody = { requestId: 'req_1', querySource: 'compact', at: 1, absent: 'expired' };
    r = await render(<CompactionDetail sessionId={SID} seq={0} initialTab="summary" />, {
      ...routes(200_000),
      [k]: { ...compaction, rawBody: gone, rawCalls: [gone] },
    });
    const text = r.container.querySelector('[role="tabpanel"]')?.textContent ?? '';
    expect(text.split('已超过保留期限').length - 1).toBe(2);
    // Codex exposes no bodies: it says so instead of pointing at the setup page.
    r.unmount();
    const cid = 'codex:00000000-0000-4000-8000-000000000002';
    r = await render(<CompactionDetail sessionId={cid} seq={0} />, {
      [`/api/compactions/${encodeURIComponent(`${cid}#k0`)}`]: {
        ...compaction,
        compaction: { ...compaction.compaction, sessionId: cid },
      },
      [`/api/sessions/${encodeURIComponent(cid)}/tree`]: tree,
    });
    await click(tab(r.container, '摘要'));
    expect(r.container.querySelector('[role="tabpanel"]')?.textContent).toContain(
      '未记录（Codex 不提供请求内容）',
    );
  });

  it('shows "–" for the share when the window is unknown', async () => {
    r = await render(<CompactionDetail sessionId={SID} seq={0} />, routes(null));
    const text = r.container.querySelector('[role="tabpanel"]')?.textContent ?? '';
    expect(text).toMatch(/of context window\s*–/);
  });
});
