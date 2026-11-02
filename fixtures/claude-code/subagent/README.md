# claude-code/subagent

Claude Code session that launches a subagent. Collected from a real local session by `scripts/collect-fixtures.ts` and redacted (see `../../README.md`).

Native ids: `3edfb073-612d-47e8-bb06-e4dd942889a3`, `agent-af0903e419966eaf4`

## Window

- `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl`: lines 0–158 of 648 (0-based, inclusive) — session start through the end of the last turn that references the subagent(s)
- `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3/subagents/agent-af0903e419966eaf4.jsonl`: lines 0–114 of 115 (0-based, inclusive) — complete subagent transcript
- `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3/subagents/agent-af0903e419966eaf4.meta.json`: lines 0–0 of 1 (0-based, inclusive) — subagent metadata

## Coverage

### `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3.jsonl`

- 159 lines, 685094 bytes
- CLI versions: 2.1.312; models: claude-opus-5-5
- Record types: `api-request` ×11, `api-request-blob` ×11, `api-request-shape` ×2, `assistant` ×18, `atis-latch` ×8, `attachment` ×37, `file-history-snapshot` ×2, `last-prompt` ×8, `mode` ×8, `permission-mode` ×8, `queue-operation` ×12, `system/stop_hook_summary` ×4, `system/turn_duration` ×4, `tools-used` ×9, `user` ×17
- Attachment types: `agent_listing_delta` ×1, `auto_mode` ×1, `command_permissions` ×1, `credential_org` ×1, `date` ×1, `deferred_tools_delta` ×1, `deferred_tools_record` ×1, `environment` ×1, `hook_success` ×19, `mcp_instructions_delta` ×1, `model` ×1, `prompt_snapshot` ×2, `queued_command` ×3, `remote_session_change` ×1, `session_context` ×1, `skill_listing` ×1
- Turn starts (by promptSource): `system` ×3; turn_duration records: 4
- Steps (distinct assistant message.id): 11
- Content block types: `text` ×21, `thinking` ×7, `tool_addition` ×3, `tool_result` ×9, `tool_use` ×9
- Tool uses: `Agent` ×1, `AskUserQuestion` ×2, `Bash` ×1, `SendMessage` ×4, `ToolSearch` ×1
- Hook runs (hook_success): `PostToolUse` ×7, `PreToolUse` ×7, `SessionStart` ×1, `Stop` ×4

### `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3/subagents/agent-af0903e419966eaf4.jsonl`

- 115 lines, 597964 bytes
- CLI versions: 2.1.312; models: claude-sonnet-5-5
- Record types: `api-request` ×10, `api-request-blob` ×15, `api-request-shape` ×1, `assistant` ×23, `attachment` ×47, `user` ×19
- Attachment types: `credential_org` ×1, `date` ×1, `deferred_tools_record` ×3, `environment` ×1, `hook_success` ×34, `mcp_instructions_delta` ×1, `model` ×1, `prompt_snapshot` ×2, `queued_command` ×1, `read_truncation_notice` ×1, `session_context` ×1
- Turn starts (by promptSource): —; turn_duration records: 0
- Steps (distinct assistant message.id): 10
- Content block types: `text` ×6, `thinking` ×15, `tool_result` ×22, `tool_use` ×29
- Tool uses: `Edit` ×6, `Read` ×18, `SubagentHandback` ×5
- Hook runs (hook_success): `PostToolUse` ×13, `PostToolUseFailure` ×1, `PreToolUse` ×14, `SubagentStart` ×3, `SubagentStop` ×3

### `project-2/3edfb073-612d-47e8-bb06-e4dd942889a3/subagents/agent-af0903e419966eaf4.meta.json`

Subagent `.meta.json` (links the transcript to the parent `toolUseId`).

## Notes

- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.
- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.
- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.
