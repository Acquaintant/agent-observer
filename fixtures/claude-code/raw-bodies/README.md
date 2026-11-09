# claude-code/raw-bodies

Short Claude Code session with its raw API request / response bodies and a /compact. Collected from a real local session by `scripts/collect-fixtures.ts` and redacted (see `../../README.md`).

Native ids: `81ef124f-c95f-4fde-8182-b1b52230c0ce`

## Window

- `project-1/81ef124f-c95f-4fde-8182-b1b52230c0ce.jsonl`: lines 0–18 + 21–33 + 35–51 + 53–63 + 65–111 + 118–133 of 134 (0-based, inclusive) — the whole transcript except `api-request-blob` records
- `raw-bodies/index.jsonl`: lines 0–5 of 6 (0-based, inclusive) — every index line of the session
- `raw-bodies/2ecf3c0c-2978-4887-ad3b-5eb5ecb0d5e4.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrrymmarru5nGsjUxyfp.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/cb15cad4-9b70-4d04-8842-9c672461cf29.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrryw9QdLUbyKmshDfxq.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/9bf13432-48dc-4cf5-85aa-694bd76919c6.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrs2Y4g6UrAo5YvgTtuj.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/833a285d-031c-4064-8d26-97219d716b1a.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrs37HvoUmqAN7i6X2Dg.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/23f3f053-7038-4f82-95c6-3089bbae4869.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrs3R4mLsrx2JjU3YLwM.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/7a1af56f-641f-4260-9d72-64cdba047cf1.request.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file
- `raw-bodies/req_011Cgrs4Gz7SZcBeFJHb8hiC.response.json`: lines 0–0 of 1 (0-based, inclusive) — the whole file

## Coverage

### `project-1/81ef124f-c95f-4fde-8182-b1b52230c0ce.jsonl`

- 123 lines, 480803 bytes
- CLI versions: 2.1.319; models: claude-haiku-5-5
- Record types: `api-request` ×5, `api-request-shape` ×2, `assistant` ×7, `atis-latch` ×8, `attachment` ×50, `cost-state` ×4, `last-prompt` ×8, `mode` ×5, `queue-operation` ×8, `session-owner` ×8, `system/compact_boundary` ×1, `system/stop_hook_summary` ×3, `tools-used` ×5, `user` ×9
- Attachment types: `agent_listing_delta` ×2, `credential_org` ×2, `date` ×2, `deferred_tools_delta` ×4, `environment` ×2, `file` ×1, `hook_success` ×16, `mcp_instructions_delta` ×3, `model` ×2, `prompt_snapshot` ×4, `remote_session_change` ×2, `session_context` ×2, `skill_listing` ×2, `thinking_drop` ×1, `total_tokens_reminder` ×5
- Turn starts (by promptSource): `sdk` ×3; turn_duration records: 0
- Steps (distinct assistant message.id): 5
- Content block types: `text` ×3, `thinking` ×2, `tool_result` ×2, `tool_use` ×2
- Tool uses: `Bash` ×1, `Read` ×1
- Hook runs (hook_success): `PostToolBatch` ×2, `PostToolUse` ×2, `PreToolUse` ×4, `SessionStart` ×5, `Stop` ×3
- Compaction: `{"trigger":"manual","preTokens":29606,"postTokens":9256,"durationMs":10189,"hasLogicalParentUuid":true,"preservedMessages":5,"compactSummaryRecords":1}`

### `raw-bodies/index.jsonl`

- raw-bodies index, 2470 bytes

### `raw-bodies/2ecf3c0c-2978-4887-ad3b-5eb5ecb0d5e4.request.json`

- raw API body, 75241 bytes

### `raw-bodies/req_011Cgrrymmarru5nGsjUxyfp.response.json`

- raw API body, 1164 bytes

### `raw-bodies/cb15cad4-9b70-4d04-8842-9c672461cf29.request.json`

- raw API body, 1735 bytes

### `raw-bodies/req_011Cgrryw9QdLUbyKmshDfxq.response.json`

- raw API body, 954 bytes

### `raw-bodies/9bf13432-48dc-4cf5-85aa-694bd76919c6.request.json`

- raw API body, 77313 bytes

### `raw-bodies/req_011Cgrs2Y4g6UrAo5YvgTtuj.response.json`

- raw API body, 1060 bytes

### `raw-bodies/833a285d-031c-4064-8d26-97219d716b1a.request.json`

- raw API body, 6025 bytes

### `raw-bodies/req_011Cgrs37HvoUmqAN7i6X2Dg.response.json`

- raw API body, 2366 bytes

### `raw-bodies/23f3f053-7038-4f82-95c6-3089bbae4869.request.json`

- raw API body, 88325 bytes

### `raw-bodies/req_011Cgrs3R4mLsrx2JjU3YLwM.response.json`

- raw API body, 8053 bytes

### `raw-bodies/7a1af56f-641f-4260-9d72-64cdba047cf1.request.json`

- raw API body, 78580 bytes

### `raw-bodies/req_011Cgrs4Gz7SZcBeFJHb8hiC.response.json`

- raw API body, 2317 bytes

## Notes

- Text content, paths, account ids and secrets are replaced by same-length placeholders; ids, hashes, timestamps, numbers, model names and record structure are original.
- Lines outside the window were dropped, so references to records before the window (e.g. `parentUuid`, `api-request.base`, preserved-message uuids) may dangle.
- Embedded JSON strings (e.g. Codex `arguments`) are re-serialised and may differ in whitespace from the original.
- Captured with `OTEL_LOG_RAW_API_BODIES=file:<dir>` set on the command line only (`claude -p`, then `--resume` for a second turn, `/compact` and one more turn). `raw-bodies/` is that directory: `index.jsonl` and one `.request.json` / `.response.json` per API call.
- The joins hold after redaction: `message_uuid` = transcript record `uuid`, `message_id` = `message.id`, `request_id` = `requestId`; the `compact` call matches no transcript record and is paired with the compaction by time.
- `metadata.user_id` of the request bodies had its device id and account uuid replaced (same shape); the session id in it is kept.
