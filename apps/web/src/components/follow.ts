/**
 * "跟随最新" (follow latest) for the ledger of a live session (design.md §7 实时模式): new rows that
 * arrive over SSE scroll into view while it is on; scrolling up by hand turns it off. The choice is
 * a per-viewer preference in localStorage (absent or unreadable storage = on).
 */
export const FOLLOW_KEY = 'agent-observer.ledger.follow';

/** Pixels from the bottom that still count as "at the end". */
export const AT_END_PX = 48;

export function readFollow(
  storage: Pick<Storage, 'getItem'> | undefined = globalStorage(),
): boolean {
  try {
    return storage?.getItem(FOLLOW_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeFollow(
  on: boolean,
  storage: Pick<Storage, 'setItem'> | undefined = globalStorage(),
): void {
  try {
    storage?.setItem(FOLLOW_KEY, on ? '1' : '0');
  } catch {
    // private mode / blocked storage: the toggle still works for this page
  }
}

function globalStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export interface ScrollPos {
  top: number;
  height: number;
  client: number;
}

/** A manual scroll up (away from the end) turns following off; programmatic scrolls go down. */
export function scrolledAwayUp(prevTop: number, now: ScrollPos): boolean {
  return now.top < prevTop - 1 && now.height - now.client - now.top > AT_END_PX;
}
