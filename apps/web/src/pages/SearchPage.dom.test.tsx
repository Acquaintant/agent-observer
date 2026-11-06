// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { searchPage } from '../testing/data';
import { byText, click, type Rendered, render } from '../testing/dom';
import { SearchPage } from './SearchPage';

let r: Rendered | undefined;
afterEach(() => {
  r?.unmount();
  r = undefined;
});

describe('SearchPage (DOM)', () => {
  it('groups hits by session, links each hit to its step and pages with the cursor', async () => {
    r = await render(<SearchPage q="parser" />, {
      '/api/search': (u: URL) =>
        u.searchParams.get('cursor') === 'next' ? searchPage(null, 2, 3) : searchPage('next', 3),
    });
    const c = r.container;
    expect(r.requests[0]).toMatch(/^\/api\/search\?q=parser&limit=50/);
    expect(c.textContent).toContain('3+ hits in 1 sessions');
    expect(c.querySelectorAll('section')).toHaveLength(1);
    expect(c.querySelector('section a')?.textContent).toContain('Demo session');
    const hits = c.querySelectorAll('section li a');
    expect(hits).toHaveLength(3);
    expect(hits[0]?.getAttribute('href')).toMatch(/step=0/);
    expect(hits[1]?.textContent).toContain('tool');
    await click(byText(c, 'button', /more/i)[0] ?? c.querySelector('button:not([role])'));
    expect(r.requests.some((x) => x.includes('cursor=next'))).toBe(true);
    expect(c.querySelectorAll('section li a')).toHaveLength(5);
    expect(c.textContent).toContain('5 hits in 1 sessions');
  });

  it('asks for a query when it is empty and sends no request', async () => {
    r = await render(<SearchPage q="" />, {});
    expect(r.container.textContent).toContain('type a query in the search box');
    expect(r.requests).toEqual([]);
  });
});
