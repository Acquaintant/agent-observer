import { describe, expect, it } from 'vitest';
import { claudeContextWindow } from '../src/context-window';

describe('claudeContextWindow', () => {
  it('maps model ids through the table (longest prefix, dated and provider ids)', () => {
    expect(claudeContextWindow('claude-opus-4-6', null)).toBe(1_000_000);
    expect(claudeContextWindow('claude-opus-5-5', 10)).toBe(1_000_000);
    expect(claudeContextWindow('claude-mythos-preview', 10)).toBe(1_000_000);
    expect(claudeContextWindow('claude-sonnet-4-6', 10)).toBe(1_000_000);
    expect(claudeContextWindow('claude-sonnet-4-5-20250929', 10)).toBe(200_000);
    expect(claudeContextWindow('claude-opus-4-1-20250805', 10)).toBe(200_000);
    expect(claudeContextWindow('claude-haiku-4-5-20251001', 10)).toBe(200_000);
    expect(claudeContextWindow('claude-3-5-haiku-20241022', 10)).toBe(200_000);
    expect(claudeContextWindow('us.anthropic.claude-sonnet-4-20250514-v1:0', 10)).toBe(200_000);
    expect(claudeContextWindow('claude-sonnet-4-5@20250929', 10)).toBe(200_000);
  });

  it('detects the 1M variants: [1m] suffix, or observed context above 200K', () => {
    expect(claudeContextWindow('claude-sonnet-4-5[1m]', 10)).toBe(1_000_000);
    expect(claudeContextWindow('claude-sonnet-4-5-20250929', 200_000)).toBe(200_000);
    expect(claudeContextWindow('claude-sonnet-4-5-20250929', 200_001)).toBe(1_000_000);
    expect(claudeContextWindow('some-unknown-model', 350_000)).toBe(1_000_000);
  });

  it('is unknown (null → "–") for unknown or missing ids', () => {
    expect(claudeContextWindow('<synthetic>', 1000)).toBeNull();
    expect(claudeContextWindow(undefined, null)).toBeNull();
    expect(claudeContextWindow('gpt-5', 1000)).toBeNull();
  });
});
