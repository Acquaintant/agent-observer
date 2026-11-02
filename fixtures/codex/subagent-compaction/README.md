# codex/subagent-compaction

Codex sub-agent thread with a `compacted` record, plus the parent turn that spawned it. Collected from a real local session by `scripts/collect-fixtures.ts` and redacted (see `../../README.md`).

Native ids: `01a157ee-e427-78f2-bcd2-496f9f45080c`, `01a15767-13f8-7172-b2bb-faba581deb17`

## Window

- `sessions/2026/10/20/rollout-2026-10-20T14-10-36-01a157ee-e427-78f2-bcd2-496f9f45080c.jsonl`: lines 0–170 of 171 (0-based, inclusive) — complete rollout
- `sessions/2026/10/20/rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl`: lines 0–0 + 3112–3484 of 3613 (0-based, inclusive) — parent header + from the preceding compaction (its token_usage_record and `compacted` record) through the end of the spawning turn

## Coverage

### `sessions/2026/10/20/rollout-2026-10-20T14-10-36-01a157ee-e427-78f2-bcd2-496f9f45080c.jsonl`

- 171 lines, 807108 bytes
- CLI versions: 0.163.0-alpha.10.2
- session_meta: `[{"id":"01a157ee-e427-78f2-bcd2-496f9f45080c","threadSource":"subagent","hasParentThreadId":true,"hasForkedFromId":true,"hasBaseInstructions":true},{"id":"01a15767-13f8-7172-b2bb-faba581deb17","threadSource":"user","hasParentThreadId":false,"hasForkedFromId":false,"hasBaseInstructions":true}]`
- Record types: `compacted` ×1, `event_msg:item_completed` ×39, `event_msg:task_complete` ×3, `event_msg:task_started` ×3, `event_msg:thread_settings_applied` ×1, `event_msg:token_count` ×22, `inter_agent_communication_metadata` ×8, `response_item:agent_message` ×8, `response_item:custom_tool_call` ×14, `response_item:custom_tool_call_output` ×14, `response_item:function_call` ×4, `response_item:function_call_output` ×4, `response_item:message` ×8, `response_item:reasoning` ×13, `session_meta` ×2, `token_usage_record` ×20, `turn_context` ×4, `world_state` ×3
- function_call: `send_message` ×4; custom_tool_call: `exec` ×14
- item_completed: `AgentMessage` ×2, `CommandExecution` ×13, `FileChange` ×7, `Reasoning` ×13, `SubAgentActivity` ×4
- compacted: `[{"replacementHistoryItems":32,"hasCompactionResponseId":true,"compactionUsageInWindow":false}]`

### `sessions/2026/10/20/rollout-2026-10-20T11-42-16-01a15767-13f8-7172-b2bb-faba581deb17.jsonl`

- 374 lines, 1158015 bytes
- CLI versions: 0.163.0-alpha.10.2
- session_meta: `[{"id":"01a15767-13f8-7172-b2bb-faba581deb17","threadSource":"user","hasParentThreadId":false,"hasForkedFromId":false,"hasBaseInstructions":true}]`
- Record types: `compacted` ×1, `event_msg:item_completed` ×115, `event_msg:task_complete` ×2, `event_msg:task_started` ×1, `event_msg:thread_settings_applied` ×1, `event_msg:token_count` ×49, `inter_agent_communication_metadata` ×8, `response_item:agent_message` ×8, `response_item:custom_tool_call` ×26, `response_item:custom_tool_call_output` ×26, `response_item:function_call` ×16, `response_item:function_call_output` ×16, `response_item:message` ×13, `response_item:reasoning` ×40, `session_meta` ×1, `token_usage_record` ×46, `turn_context` ×2, `world_state` ×3
- function_call: `followup_task` ×1, `list_agents` ×1, `send_message` ×7, `spawn_agent` ×1, `wait_agent` ×6; custom_tool_call: `exec` ×26
- item_completed: `AgentMessage` ×8, `CollabAgentToolCall` ×6, `CommandExecution` ×42, `ContextCompaction` ×1, `FileChange` ×5, `Reasoning` ×40, `SubAgentActivity` ×11, `UserMessage` ×2
- compacted: `[{"replacementHistoryItems":34,"hasCompactionResponseId":true,"compactionUsageInWindow":true}]`

## Notes

- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.
- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.
- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.
