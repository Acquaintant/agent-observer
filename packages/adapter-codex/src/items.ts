/** Responses API items (`response_item` payloads, `replacement_history` entries) → blocks. */
import type { ContentBlockInput, ContentFlag, ContentRole } from '@agent-observer/model';
import { arr, isObj, type Obj, str } from './json';

const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/s;

/** One `content` part (input_text / output_text / input_image / …) → block. */
function partBlock(
  c: Obj,
  role: ContentRole,
  flags: ContentFlag[],
  nativeId: string | undefined,
): ContentBlockInput | null {
  const base = nativeId !== undefined ? { nativeId } : {};
  const type = str(c.type);
  if (type === 'input_text' || type === 'output_text' || type === 'text' || type === 'Text') {
    return { role, kind: 'text', text: str(c.text) ?? '', flags, ...base };
  }
  if (type === 'input_image' || type === 'image') {
    const url = str(c.image_url) ?? '';
    const m = DATA_URL_RE.exec(url);
    if (m)
      return {
        role,
        kind: 'image',
        data: m[2] as string,
        mediaType: m[1] as string,
        flags,
        ...base,
      };
    return { role, kind: 'image', text: url, flags, ...base };
  }
  if (type === 'encrypted_content') return null;
  return { role, kind: 'meta', text: JSON.stringify(c), flags, ...base };
}

/** Message content (string or part array) → blocks. Encrypted-only content → one encrypted block. */
export function messageBlocks(
  content: unknown,
  role: ContentRole,
  flags: ContentFlag[],
  nativeId: string | undefined,
): ContentBlockInput[] {
  const base = nativeId !== undefined ? { nativeId } : {};
  if (typeof content === 'string') return [{ role, kind: 'text', text: content, flags, ...base }];
  const out: ContentBlockInput[] = [];
  let encrypted = false;
  for (const c of arr(content) ?? []) {
    if (!isObj(c)) continue;
    if (c.type === 'encrypted_content') encrypted = true;
    const b = partBlock(c, role, flags, nativeId);
    if (b) out.push(b);
  }
  if (out.length === 0 && encrypted) {
    out.push({ role, kind: 'text', text: '', flags: [...flags, 'encrypted'], ...base });
  }
  return out;
}

/** Plain text of message content, for prompt classification. */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  return (arr(content) ?? [])
    .map((c) => (isObj(c) ? (str(c.text) ?? '') : ''))
    .filter((t) => t.length > 0)
    .join('\n');
}

/**
 * `reasoning` item → one block: the summary (or raw reasoning content) when recorded, otherwise
 * an empty block flagged `encrypted` (only `encrypted_content` was kept; design.md §7).
 */
export function reasoningBlock(p: Obj, flags: ContentFlag[]): ContentBlockInput {
  const nativeId = str(p.id);
  const parts = [...(arr(p.summary) ?? []), ...(arr(p.content) ?? [])]
    .map((x) => (isObj(x) ? str(x.text) : undefined))
    .filter((x): x is string => x !== undefined && x.length > 0);
  const base = nativeId !== undefined ? { nativeId } : {};
  if (parts.length > 0)
    return { role: 'assistant', kind: 'reasoning', text: parts.join('\n\n'), flags, ...base };
  return {
    role: 'assistant',
    kind: 'reasoning',
    text: '',
    flags: [...flags, 'encrypted'],
    ...base,
  };
}

/** Tool output (string or content parts) → text. */
export function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (isObj(output)) {
    const c = str(output.content);
    if (c !== undefined) return c;
    return JSON.stringify(output);
  }
  const parts: string[] = [];
  for (const c of arr(output) ?? []) {
    if (!isObj(c)) continue;
    const t = str(c.text);
    if (t !== undefined) parts.push(t);
    else if (c.type === 'input_image') parts.push('[image]');
    else parts.push(JSON.stringify(c));
  }
  return parts.join('\n');
}

/**
 * One `replacement_history` / inherited item → context blocks (flag `replayed`): messages,
 * reasoning, tool calls and outputs. `compaction` (the encrypted summary) and
 * `additional_tools` (the request header) are handled by the caller.
 */
export function replayBlocks(item: Obj): ContentBlockInput[] {
  const flags: ContentFlag[] = ['replayed'];
  const id = str(item.id);
  const base = id !== undefined ? { nativeId: id } : {};
  switch (str(item.type)) {
    case 'message': {
      const role = str(item.role);
      const r: ContentRole =
        role === 'assistant'
          ? 'assistant'
          : role === 'developer'
            ? 'developer'
            : role === 'system'
              ? 'system'
              : 'user';
      return messageBlocks(item.content, r, flags, id);
    }
    case 'agent_message':
      return messageBlocks(item.content, 'user', flags, id);
    case 'reasoning':
      return [reasoningBlock(item, flags)];
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call':
    case 'tool_search_call': {
      const callId = str(item.call_id);
      return [
        {
          role: 'assistant',
          kind: 'tool_use',
          text: str(item.arguments) ?? str(item.input) ?? JSON.stringify(item.action ?? null),
          flags,
          ...base,
          ...(callId !== undefined ? { toolCallId: callId } : {}),
        },
      ];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'tool_search_output': {
      const callId = str(item.call_id);
      return [
        {
          role: 'tool',
          kind: 'tool_result',
          text: outputText(item.output ?? item.tools ?? null),
          flags,
          ...base,
          ...(callId !== undefined ? { toolCallId: callId } : {}),
        },
      ];
    }
    default:
      return [{ role: 'system', kind: 'meta', text: JSON.stringify(item), flags, ...base }];
  }
}
