/**
 * Request header of a Codex request (design.md §4.2): base instructions, tool definitions and
 * the turn settings that shape the request (model, effort, approval / sandbox policy). Hashed
 * like Claude's: sha256(system ‖ tools ‖ canonical params); emitted once per hash.
 */
import { createHash } from 'node:crypto';
import { arr, canonicalJson, isObj, type Obj, obj, str } from './json';

export interface HeaderInputs {
  system?: string;
  tools?: unknown[];
  params: Record<string, unknown>;
}

export interface Header {
  hash: string;
  system?: string;
  tools: string;
  toolNames: string[];
  params: Record<string, unknown>;
  model?: string;
}

/** Tool names, with namespaced tools flattened to `namespace.name`. */
export function toolNames(tools: unknown[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (!isObj(t)) continue;
    const name = str(t.name);
    if (t.type === 'namespace' && Array.isArray(t.tools)) {
      for (const sub of t.tools) {
        const n = isObj(sub) ? str(sub.name) : undefined;
        if (n !== undefined) out.push(name ? `${name}.${n}` : n);
      }
    } else if (name !== undefined) out.push(name);
  }
  return out;
}

/** The request-shaping fields of `turn_context` (prompts and ids excluded). */
export function turnParams(tc: Obj): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'model',
    'effort',
    'summary',
    'approval_policy',
    'approvals_reviewer',
    'sandbox_policy',
    'file_system_sandbox_policy',
    'permission_profile',
    'active_permission_profile',
    'personality',
  ]) {
    if (tc[k] !== undefined && tc[k] !== null) out[k] = tc[k];
  }
  const mode = str(obj(tc.collaboration_mode)?.mode);
  if (mode !== undefined) out.collaboration_mode = mode;
  return out;
}

export function buildHeader(h: HeaderInputs): Header {
  const system = h.system !== undefined ? JSON.stringify(h.system) : undefined;
  const list = arr(h.tools) ?? [];
  const tools = JSON.stringify(list);
  const hash = createHash('sha256')
    .update(`${system ?? ''}\u0000${tools}\u0000${canonicalJson(h.params)}`)
    .digest('hex');
  const model = str(h.params.model);
  return {
    hash,
    tools,
    toolNames: toolNames(list),
    params: h.params,
    ...(system !== undefined ? { system } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}
