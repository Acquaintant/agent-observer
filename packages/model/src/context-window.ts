/**
 * Context-window sizes for Claude models (design.md §7 "触发"). Claude Code transcripts do not
 * record the window, so it is derived from the model id; Codex records it (`model_context_window`)
 * and that value always wins.
 *
 * Source: Anthropic model overview (`max_input_tokens` in the Models API), as of 2026-10.
 * Entries are id prefixes; the longest matching prefix wins, so dated ids
 * (`claude-sonnet-4-5-20250929`) and provider ids (`us.anthropic.claude-…`) both match.
 */
const CLAUDE_WINDOWS: readonly (readonly [prefix: string, window: number])[] = [
  // 1M-token window by default
  ['claude-fable-5', 1_000_000], // fable-5, fable-5-1
  ['claude-mythos-5', 1_000_000],
  ['claude-mythos-preview', 1_000_000],
  ['claude-opus-5', 1_000_000], // opus-5, opus-5-5
  ['claude-opus-4-8', 1_000_000],
  ['claude-opus-4-7', 1_000_000],
  ['claude-opus-4-6', 1_000_000],
  ['claude-sonnet-5', 1_000_000], // sonnet-5, sonnet-5-5
  ['claude-sonnet-4-6', 1_000_000],
  ['claude-haiku-5', 1_000_000], // haiku-5-5
  // 200K by default (Sonnet 4 / 4.5 have an opt-in 1M variant, see below)
  ['claude-haiku-4', 200_000],
  ['claude-opus-4', 200_000], // opus-4, 4-1, 4-5
  ['claude-sonnet-4', 200_000], // sonnet-4, 4-5
  ['claude-3', 200_000],
];

const WINDOW_200K = 200_000;
const WINDOW_1M = 1_000_000;

/**
 * The window of a Claude session, or `null` when unknown (the UI then shows "–").
 * - A `[1m]` suffix (Claude Code's model alias for the `context-1m` beta) means 1M.
 * - A context larger than the table's window proves the larger variant: observed context above
 *   200K means 1M (the beta header itself is not in the transcript).
 * - Unknown ids stay `null`, unless the observed context already exceeds 200K.
 */
export function claudeContextWindow(
  model: string | null | undefined,
  peakContextTokens: number | null | undefined,
): number | null {
  const peak = peakContextTokens ?? 0;
  const id = (model ?? '').trim().toLowerCase();
  if (/\[1m\]$/.test(id)) return WINDOW_1M;
  const bare = id.replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '').replace(/@.*$/, '');
  let best: readonly [string, number] | undefined;
  for (const e of CLAUDE_WINDOWS)
    if (bare.startsWith(e[0]) && (!best || e[0].length > best[0].length)) best = e;
  const w = best?.[1] ?? null;
  if (peak > (w ?? WINDOW_200K)) return WINDOW_1M;
  return w;
}
