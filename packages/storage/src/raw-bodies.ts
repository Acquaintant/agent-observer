/**
 * Pairing compaction calls with compactions (design.md §4.4), shared by every Storage
 * implementation: the transcript does not carry the request id of a compaction call, so the
 * captured `compact` bodies of a session are matched to its compactions by time.
 */

/**
 * A compact body is normally written just before its boundary record. Only a compaction that
 * has none there may take those written up to this long after its boundary's own timestamp.
 */
export const COMPACT_SLACK_MS: number = 5_000;

/**
 * Which bodies belong to which compaction: index in `compactions` → body ids in time order.
 * Both lists are taken in time order (the function sorts copies).
 *
 * 1. The calls are made before the boundary is written, and a compaction can make several (a
 *    first attempt that returns next to nothing, then the real one): a compaction takes every
 *    body at or before its boundary and after the boundary before it.
 * 2. Only a compaction left without any looks past its boundary: the bodies within
 *    `COMPACT_SLACK_MS` after it and before the next boundary (the two timestamps come from
 *    different records). So a body just after a boundary is never taken from the compaction
 *    whose own calls are there, and two compactions a few seconds apart keep their own.
 */
export function pairCompactBodies(
  compactions: readonly { at: number }[],
  bodies: readonly { id: number; at: number }[],
): Map<number, number[]> {
  const comps = compactions.map((c, index) => ({ at: c.at, index })).sort((a, b) => a.at - b.at);
  const sorted = [...bodies].sort((a, b) => a.at - b.at || a.id - b.id);
  const used = new Set<number>();
  const pairs = new Map<number, number[]>();
  const take = (comp: { index: number }, found: readonly { id: number }[]) => {
    if (found.length === 0) return;
    for (const b of found) used.add(b.id);
    pairs.set(
      comp.index,
      found.map((b) => b.id),
    );
  };
  comps.forEach((c, i) => {
    const floor = comps[i - 1]?.at ?? Number.NEGATIVE_INFINITY;
    take(
      c,
      sorted.filter((b) => !used.has(b.id) && b.at > floor && b.at <= c.at),
    );
  });
  comps.forEach((c, i) => {
    if (pairs.has(c.index)) return;
    const ceil = Math.min(c.at + COMPACT_SLACK_MS, comps[i + 1]?.at ?? Number.POSITIVE_INFINITY);
    take(
      c,
      sorted.filter((b) => !used.has(b.id) && b.at > c.at && b.at <= ceil),
    );
  });
  return pairs;
}
