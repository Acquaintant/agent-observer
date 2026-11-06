// @vitest-environment happy-dom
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
    expect(panel()).toContain('未记录（v2 可补）');
    expect(panel()).toContain('Summary: the parser was refactored');
    await click(tab(c, '前后对比'));
    expect(panel()).toMatch(/estimate 2\.0k → 1\.0k \(−1\.0k\)/);
    expect(tab(c, '前后对比').getAttribute('aria-selected')).toBe('true');
  });

  it('shows "–" for the share when the window is unknown', async () => {
    r = await render(<CompactionDetail sessionId={SID} seq={0} />, routes(null));
    const text = r.container.querySelector('[role="tabpanel"]')?.textContent ?? '';
    expect(text).toMatch(/of context window\s*–/);
  });
});
