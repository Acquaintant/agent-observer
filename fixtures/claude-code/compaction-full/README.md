# claude-code/compaction-full

Whole Claude Code session with an automatic compaction (complete pre-compaction context). Collected from a real local session by `scripts/collect-fixtures.ts` and redacted (see `../../README.md`).

Native ids: `84210e8c-5014-42d7-b8ea-af2a43bafdcd`

## Window

- `project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl`: lines 0–24 + 27–59 + 61–93 + 95–197 + 200–246 + 249–329 + 332–383 + 385–399 + 402–465 + 468–479 + 481–521 + 523–529 + 532–545 + 547–579 + 581–645 + 648–690 of 691 (0-based, inclusive) — the whole transcript except `api-request-blob` records; inline base64 media shortened

## Coverage

### `project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl`

- 668 lines, 2261329 bytes
- CLI versions: 2.1.314; models: claude-opus-5-5
- Record types: `ai-title` ×42, `api-request` ×55, `api-request-shape` ×2, `assistant` ×116, `atis-latch` ×44, `attachment` ×167, `cost-state` ×2, `file-history-delta` ×5, `file-history-snapshot` ×6, `last-prompt` ×45, `mode` ×44, `permission-mode` ×44, `queue-operation` ×2, `system/away_summary` ×1, `system/compact_boundary` ×1, `system/informational` ×3, `system/stop_hook_summary` ×5, `system/turn_duration` ×5, `tools-used` ×5, `user` ×74
- Attachment types: `agent_listing_delta` ×2, `auto_mode` ×1, `compact_file_reference` ×2, `credential_org` ×1, `date` ×1, `deferred_tools_delta` ×2, `deferred_tools_record` ×5, `edited_text_file` ×2, `environment` ×4, `file` ×3, `hook_success` ×131, `instructions` ×1, `mcp_instructions_delta` ×2, `model` ×2, `prompt_snapshot` ×2, `queued_command` ×1, `remote_session_change` ×1, `session_context` ×1, `silent_turn_reminder` ×1, `skill_listing` ×2
- Turn starts (by promptSource): `typed` ×5; turn_duration records: 5
- Steps (distinct assistant message.id): 55
- Content block types: `text` ×21, `thinking` ×33, `tool_result` ×62, `tool_use` ×62
- Tool uses: `Bash` ×40, `Edit` ×4, `Read` ×11, `ToolSearch` ×1, `Write` ×6
- Hook runs (hook_success): `PostToolUse` ×60, `PostToolUseFailure` ×2, `PreToolUse` ×62, `SessionStart` ×2, `Stop` ×5
- Compaction: `{"trigger":"auto","preTokens":208861,"postTokens":12422,"durationMs":30417,"hasLogicalParentUuid":true,"preservedMessages":7,"compactSummaryRecords":1}`

## Notes

- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.
- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.
- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.
- `api-request-blob` records were dropped (the adapter ignores them); every other record of the session is present, so the context before the compaction is complete.
- Inline base64 media longer than 256 characters (`source.data`, `toolUseResult.file.base64`) was cut to 64 characters before redaction, so image blocks are much smaller than in the original. Image token estimates come from the dimensions in the image header (PNG, GIF and WebP headers fit in the 64 characters that are kept; JPEG falls back to a flat estimate), so they are not affected.
