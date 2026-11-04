/** Record classification rules for the Codex parser (design.md §4.2). */
import type { ToolKind, TurnTrigger, Usage } from '@agent-observer/model';
import { num, type Obj } from './json';

/** Top-level record types that carry nothing observable (or only duplicates). */
export const IGNORED_TYPES: ReadonlySet<string> = new Set([
  'world_state',
  'inter_agent_communication_metadata',
]);

/**
 * `event_msg` types that are known but produce no event: mirrors of `response_item` records
 * (user_message, agent_message, agent_reasoning, …), UI state and rate limits.
 */
export const IGNORED_EVENTS: ReadonlySet<string> = new Set([
  'user_message',
  'agent_message',
  'agent_message_delta',
  'agent_reasoning',
  'agent_reasoning_raw_content',
  'agent_reasoning_section_break',
  'thread_settings_applied',
  'thread_goal_updated',
  'context_compacted',
  'exec_command_begin',
  'exec_command_output_delta',
  'patch_apply_begin',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
  'web_search_begin',
  'web_search_end',
  'background_event',
  'plan_update',
  'turn_diff',
  'entered_review_mode',
  'exited_review_mode',
  'shutdown_complete',
  'view_image_tool_call',
  'list_custom_prompts_response',
  'collab_agent_spawn_begin',
  'collab_agent_spawn_end',
  'collab_agent_interaction_begin',
  'collab_agent_interaction_end',
  'collab_waiting_begin',
  'collab_waiting_end',
  'raw_response_item',
]);

/** `item_completed` item types that mirror `response_item` records. */
export const IGNORED_ITEMS: ReadonlySet<string> = new Set([
  'Reasoning',
  'AgentMessage',
  'UserMessage',
  'McpToolCall',
  'Extension',
  'CollabAgentToolCall',
  'ImageView',
  'WebSearch',
  'Plan',
  'DynamicToolCall',
  'FunctionCallOutput',
]);

/** `response_item` types that are known but produce no event of their own. */
export const IGNORED_ITEMS_RESPONSE: ReadonlySet<string> = new Set([
  'configuration_update',
  'ghost_snapshot',
]);

/** Display name of a Responses API function call (`namespace.name` when namespaced). */
export function toolName(name: string, namespace: string | undefined): string {
  if (!namespace || namespace === 'functions' || name.startsWith(namespace)) return name;
  if (namespace.startsWith('mcp__')) return `${namespace}__${name}`;
  return `${namespace}.${name}`;
}

export function codexToolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  if (name === 'spawn_agent' || name === 'collaboration.spawn_agent') return 'subagent';
  if (
    name === 'exec_command' ||
    name === 'write_stdin' ||
    name === 'shell' ||
    name === 'local_shell' ||
    name === 'container.exec'
  )
    return 'shell';
  if (name === 'exec' || name === 'apply_patch') return 'custom';
  return 'builtin';
}

/**
 * OpenAI usage → Usage. `input_tokens` includes cached (and cache-write) tokens, so they are
 * subtracted (usage.ts: the four fields are disjoint). `cache_write_input_tokens` is assumed to
 * be counted in `input_tokens` and not in `cached_input_tokens`; it is 0 in every rollout seen
 * so far (466 threads), so the assumption is untested. `reasoning_output_tokens` is part of
 * `output_tokens`.
 */
export function codexUsage(u: Obj): Partial<Usage> {
  const input = num(u.input_tokens) ?? 0;
  const cached = num(u.cached_input_tokens) ?? 0;
  const write = num(u.cache_write_input_tokens) ?? 0;
  return {
    input: Math.max(0, input - cached - write),
    cacheRead: cached,
    cacheWrite: write,
    output: num(u.output_tokens) ?? 0,
    reasoning: num(u.reasoning_output_tokens) ?? 0,
  };
}

export function sameUsage(a: Partial<Usage> | undefined, b: Partial<Usage>): boolean {
  return (
    a !== undefined &&
    a.input === b.input &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.output === b.output &&
    a.reasoning === b.reasoning
  );
}

/** `task_started.turn_attribution.turn_trigger` → TurnTrigger. */
export function turnTrigger(trigger: string | undefined, isChild: boolean): TurnTrigger {
  if (trigger === 'user' || trigger === 'composer') return 'human';
  if (trigger === 'queue') return isChild ? 'subagent' : 'queued';
  if (trigger === undefined || trigger === 'none') return isChild ? 'subagent' : 'human';
  return 'system';
}

/** Injected context the CLI sends as a user message (not something the user typed). */
export const INJECTED_USER_RE: RegExp =
  /^\s*(<(environment_context|user_instructions|turn_aborted|subagent_notification|user_shell_command|skill|permissions|collaboration_mode)\b|# AGENTS\.md instructions)/;

/** Drops keys whose value is undefined (exactOptionalPropertyTypes-friendly construction). */
export function defined<T>(o: { [K in keyof T]: T[K] | undefined }): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}
