/** Line diff (LCS) for the system-prompt comparison in HeaderDiff. Pure. */
export type DiffLine = { op: 'same' | 'add' | 'del'; text: string };

/** Above this many cells the diff falls back to "everything changed" (keeps the UI responsive). */
const MAX_CELLS = 4_000_000;

export function diffLines(a: string[], b: string[]): DiffLine[] {
  // Common prefix / suffix first: system prompts usually differ in a few places.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ op: 'same', text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ op: 'same', text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (x.length * y.length > MAX_CELLS) {
    return [
      ...head,
      ...x.map((text) => ({ op: 'del' as const, text })),
      ...y.map((text) => ({ op: 'add' as const, text })),
      ...tail,
    ];
  }
  const w = y.length + 1;
  const lcs = new Uint32Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      lcs[i * w + j] =
        x[i] === y[j]
          ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0);
    }
  }
  const mid: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      mid.push({ op: 'same', text: x[i] as string });
      i++;
      j++;
    } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) {
      mid.push({ op: 'del', text: x[i++] as string });
    } else {
      mid.push({ op: 'add', text: y[j++] as string });
    }
  }
  while (i < x.length) mid.push({ op: 'del', text: x[i++] as string });
  while (j < y.length) mid.push({ op: 'add', text: y[j++] as string });
  return [...head, ...mid, ...tail];
}

/** System prompt blob (JSON: string or `[{type:'text', text}]`) → lines. */
export function systemLines(blobText: string): string[] {
  let text = blobText;
  try {
    const v = JSON.parse(blobText) as unknown;
    if (typeof v === 'string') text = v;
    else if (Array.isArray(v))
      text = v
        .map((b) =>
          typeof (b as { text?: unknown })?.text === 'string'
            ? (b as { text: string }).text
            : JSON.stringify(b),
        )
        .join('\n');
  } catch {
    // plain text
  }
  return text.split('\n');
}
