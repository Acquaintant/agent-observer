import type { ContentBlockInput, ContentFlag, ContentRole } from '@agent-observer/model';
import { arr, isObj, num, type Obj, str } from './json';

/** Flattens a message `content` (string or block array) into display text. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const c of arr(content) ?? []) {
    if (!isObj(c)) continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'image') parts.push('[image]');
    else if (c.type === 'tool_reference' && typeof c.tool_name === 'string')
      parts.push(`[tool: ${c.tool_name}]`);
    else if (c.type !== 'text') parts.push(JSON.stringify(c));
  }
  return parts.join('\n');
}

function imageBlock(c: Obj, role: ContentRole, flags: ContentFlag[]): ContentBlockInput {
  const src = isObj(c.source) ? c.source : {};
  const data = str(src.data);
  const mediaType = str(src.media_type) ?? 'application/octet-stream';
  return data !== undefined
    ? { role, kind: 'image', data, mediaType, flags }
    : { role, kind: 'image', text: JSON.stringify(src), flags };
}

/** User message content → blocks (text and images; tool_result blocks are handled separately). */
export function userBlocks(
  content: unknown,
  flags: ContentFlag[],
  nativeId?: string,
): ContentBlockInput[] {
  const base = nativeId !== undefined ? { nativeId } : {};
  if (typeof content === 'string')
    return [{ role: 'user', kind: 'text', text: content, flags, ...base }];
  const out: ContentBlockInput[] = [];
  for (const c of arr(content) ?? []) {
    if (!isObj(c) || c.type === 'tool_result') continue;
    if (c.type === 'text')
      out.push({ role: 'user', kind: 'text', text: str(c.text) ?? '', flags, ...base });
    else if (c.type === 'image') out.push({ ...imageBlock(c, 'user', flags), ...base });
    else out.push({ role: 'user', kind: 'meta', text: JSON.stringify(c), flags, ...base });
  }
  return out;
}

/** Assistant message content → blocks. */
export function assistantBlocks(
  content: unknown,
  flags: ContentFlag[],
  nativeId?: string,
): ContentBlockInput[] {
  const out: ContentBlockInput[] = [];
  for (const c of arr(content) ?? []) {
    if (!isObj(c)) continue;
    switch (c.type) {
      case 'text':
        out.push({ role: 'assistant', kind: 'text', text: str(c.text) ?? '', flags });
        break;
      case 'thinking':
        out.push({ role: 'assistant', kind: 'thinking', text: str(c.thinking) ?? '', flags });
        break;
      case 'redacted_thinking':
        out.push({ role: 'assistant', kind: 'thinking', text: '', flags: [...flags, 'encrypted'] });
        break;
      case 'tool_use':
      case 'server_tool_use':
        out.push({
          role: 'assistant',
          kind: 'tool_use',
          text: JSON.stringify(c.input ?? null),
          flags,
          ...(typeof c.id === 'string' ? { toolCallId: c.id } : {}),
        });
        break;
      case 'image':
        out.push(imageBlock(c, 'assistant', flags));
        break;
      default:
        out.push({ role: 'assistant', kind: 'meta', text: JSON.stringify(c), flags });
    }
  }
  // The record uuid links the blocks to compaction kept refs (preservedMessages).
  return nativeId === undefined ? out : out.map((b) => ({ ...b, nativeId }));
}

/** Text of a `tool_result` block's content. */
/**
 * Images inside a tool_result's content, as their own blocks (role `tool`, the result's call id)
 * so the context model counts them as images rather than as the "[image]" placeholder.
 */
export function toolResultImages(
  content: unknown,
  toolCallId: string,
  flags: ContentFlag[],
  nativeId?: string,
): ContentBlockInput[] {
  return (arr(content) ?? [])
    .filter((c): c is Obj => isObj(c) && c.type === 'image')
    .map((c) => ({
      ...imageBlock(c, 'tool', flags),
      toolCallId,
      ...(nativeId !== undefined ? { nativeId } : {}),
    }));
}

export function toolResultText(content: unknown): string {
  if (content === undefined || content === null) return '';
  return contentText(content);
}

/** Exit code from a structured tool result, when the tool reports one. */
export function exitCodeOf(detail: unknown): number | undefined {
  if (!isObj(detail)) return undefined;
  return num(detail.exitCode) ?? num(detail.returnCode) ?? num(detail.exit_code);
}
