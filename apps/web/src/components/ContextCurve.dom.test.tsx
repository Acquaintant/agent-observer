// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { curve, SID } from '../testing/data';
import { click, type Rendered, render } from '../testing/dom';
import { ContextCurve } from './ContextCurve';

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

describe('ContextCurve (DOM)', () => {
  it('draws the curve, the compaction drop and the window line', async () => {
    const seen: number[] = [];
    r = await render(
      <ContextCurve
        sessionId={SID}
        contextWindow={200_000}
        onCompaction={(c) => seen.push(c.seq)}
      />,
      { [`/api/sessions/${encodeURIComponent(SID)}/curve`]: curve },
    );
    const slider = r.container.querySelector('[role="slider"]');
    expect(slider?.getAttribute('aria-label')).toMatch(
      /4 steps, peak 160k, 1 compaction \(160k → 12k\)/,
    );
    expect(slider?.getAttribute('aria-valuemax')).toBe('3');
    const svg = r.container.querySelector('svg');
    expect(svg?.querySelectorAll('path, polyline').length).toBeGreaterThan(0);
    const titles = [...r.container.querySelectorAll('title')].map((t) => t.textContent);
    expect(titles).toContain('context window 200k');
    expect(titles.some((t) => t?.includes('before compaction (reported): 160k'))).toBe(true);
    const marker = [...r.container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('◆ auto'),
    );
    await click(marker);
    expect(seen).toEqual([0]);
  });

  it('omits the window line when the window is unknown', async () => {
    r = await render(<ContextCurve sessionId={SID} contextWindow={null} />, {
      [`/api/sessions/${encodeURIComponent(SID)}/curve`]: curve,
    });
    const titles = [...r.container.querySelectorAll('title')].map((t) => t.textContent ?? '');
    expect(titles.some((t) => t.startsWith('context window'))).toBe(false);
  });
});
