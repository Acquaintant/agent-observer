# claude-code/compaction

Claude Code session with an automatic compaction. Collected from a real local session by `scripts/collect-fixtures.ts` and redacted (see `../../README.md`).

Native ids: `84210e8c-5014-42d7-b8ea-af2a43bafdcd`

## Window

- `project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl`: lines 0–5 + 587–690 of 691 (0-based, inclusive) — session prelude + the turn that hit the compaction through the end of the next turn

## Coverage

### `project-1/84210e8c-5014-42d7-b8ea-af2a43bafdcd.jsonl`

- 110 lines, 1262288 bytes
- CLI versions: 2.1.314; models: claude-opus-5-5
- Record types: `ai-title` ×6, `api-request` ×7, `api-request-blob` ×2, `assistant` ×15, `atis-latch` ×7, `attachment` ×28, `cost-state` ×2, `file-history-snapshot` ×3, `last-prompt` ×8, `mode` ×7, `permission-mode` ×7, `system/away_summary` ×1, `system/compact_boundary` ×1, `system/informational` ×3, `system/stop_hook_summary` ×1, `system/turn_duration` ×1, `user` ×11
- Attachment types: `agent_listing_delta` ×1, `compact_file_reference` ×2, `deferred_tools_delta` ×1, `environment` ×1, `file` ×3, `hook_success` ×17, `mcp_instructions_delta` ×1, `model` ×1, `skill_listing` ×1
- Turn starts (by promptSource): `typed` ×1; turn_duration records: 1
- Steps (distinct assistant message.id): 7
- Content block types: `text` ×4, `thinking` ×6, `tool_result` ×9, `tool_use` ×9
- Tool uses: `Bash` ×5, `Read` ×4
- Hook runs (hook_success): `PostToolUse` ×7, `PreToolUse` ×7, `SessionStart` ×2, `Stop` ×1
- Compaction: `{"trigger":"auto","preTokens":208861,"postTokens":12422,"durationMs":30417,"hasLogicalParentUuid":true,"preservedMessages":7,"compactSummaryRecords":1}`

## Notes

- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.
- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.
- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.
