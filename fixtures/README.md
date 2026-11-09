# Fixtures

Redacted samples of real Claude Code and Codex sessions, used by the adapter, ingest and storage
contract tests (design.md Q11, architecture.md §8). Regenerate with:

    FIXTURE_SALT="$(cat /path/to/private/fixture-salt)" node scripts/collect-fixtures.ts

Layout mirrors the agents' own directories so the source layer can be pointed at a fixture:

- `claude-code/<fixture>/<project-dir>/<session>.jsonl` (+ `<session>/subagents/agent-*.jsonl`
  and `.meta.json`)
- `codex/<fixture>/sessions/YYYY/MM/DD/rollout-*.jsonl`
- `claude-code/raw-bodies/raw-bodies/`: the directory Claude Code writes raw API bodies to
  (`index.jsonl`, `<id>.request.json`, `<request id>.response.json`), next to that session's
  transcript under `project-N/`

Each fixture has a `README.md` (what it covers) and a `fixture.json` (the same, machine-readable).
`--only claude-code/compaction-full` (comma-separated) selects and writes just the named fixtures and
leaves the others untouched. `claude-code/compaction-full` is a whole session (every record except
`api-request-blob`, inline base64 media shortened), so the context before its compaction is complete;
`claude-code/compaction` is a window around the same compaction.
`claude-code/raw-bodies` is one short session captured for the purpose with
`OTEL_LOG_RAW_API_BODIES=file:<dir>` set on the command line; it is written only when asked for:
`--only claude-code/raw-bodies --claude-raw-bodies <session uuid> --raw-bodies-dir <dir>`. Its
index keeps `request_file`, `response_file` and `query_source` as they are (file names made of
ids, and an enum). `metadata.user_id` of the request bodies is JSON inside a string: its keys
(`device_id`, `account_uuid`, `session_id`) and the session id are kept, the device id and the
account uuid are replaced by placeholders of the same shape.

## Redaction

`scripts/lib/redact.ts` replaces every string with a placeholder of the same length (same UTF-16
length and UTF-8 byte length; letters, digits and CJK replaced, whitespace and punctuation kept)
unless the string is structural:

- kept: record/type tags and enums, ids (UUIDs, `toolu_`/`msg_`/`call_`/`resp_`… ids, hex hashes),
  timestamps, model names, versions, built-in tool names, field names and numbers outside
  content, booleans;
- always redacted: prompts, assistant text, thinking, tool inputs and outputs, file contents,
  system prompts and tool descriptions, paths (segment by segment, so shared prefixes stay shared),
  git branches, account identifiers (`creator_user_id`, `organizationUuid`, …), signatures,
  encrypted content, anything secret-shaped; MCP server/tool names are scrambled after the
  `mcp__` prefix;
- inside content (tool inputs/outputs, embedded JSON, file contents) numbers are scrambled
  (same digit count) and field names are scrambled unless they are built-in tool parameters;
- canonical placeholders that do not keep the original length: e-mails → `userN@example.com`
  (one placeholder per address, case-insensitive, whether it appears bare, inside text or inside
  a sentence stored in an e-mail field such as Claude's `session_context.userEmail`),
  hosts → `host-N.example`, git remotes → `owner-N/repo-N`, home directories → `userN`,
  Claude project directories → `project-N`, personal names (every git `user.name`) →
  `User N`, URL schemes other than http(s)/file/ws/ssh/git/… → `scheme-N`.

Placeholders are deterministic for a given salt (HMAC), so equal strings stay equal and linkage
between records survives. The salt comes only from the `FIXTURE_SALT` environment variable. Keep it
private: in a file readable only by you (mode 600) outside the repository, never committed or
passed on a command line. Without it a random salt is used. **Regenerating without the same salt rewrites
every placeholder in every file**, so the whole fixture diff changes.

The script refuses to write anything if a record's shape changed; if a value survived unchanged
that is not an id, a short token under an allow-listed key, or a fixed harness phrase; if
prose-like text survived; if either secret scanner fires; or if a sensitive value from the input
(home path, user name, host name, git e-mail, GitHub login/id, cwd, project directory, account
ids, e-mails, secret-shaped strings) appears in the output.
