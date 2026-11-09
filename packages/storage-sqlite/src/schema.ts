/** Kysely table types (docs/schema.sql). Times are epoch ms; JSON is TEXT; hashes are BLOBs. */
import type { Generated } from 'kysely';

type Int = number;
type NInt = number | null;
type NText = string | null;

interface RawCols {
  raw_file_id: NInt;
  raw_line: NInt;
  raw_offset: NInt;
  raw_len: NInt;
}

export interface SchemaMigrationsTable {
  version: Int;
  name: string;
  applied_at: Int;
}

export interface AppStateTable {
  key: string;
  value: string;
}

export interface SourcesTable {
  id: Generated<Int>;
  kind: string;
  root_path: string;
  archive_policy: string;
  /** 'root' (a configured, scanned root) | 'import' (files named by an explicit import). */
  origin: Generated<string>;
}

export interface FilesTable {
  id: Generated<Int>;
  source_id: Int;
  path: string;
  role: string;
  native_session_id: NText;
  codec: Generated<string>;
  dev: NInt;
  ino: NInt;
  size: Generated<Int>;
  mtime_ms: NInt;
  /** 0004_ctime */
  ctime_ms: NInt;
  head_hash: Uint8Array | null;
  committed_offset: Generated<Int>;
  committed_line: Generated<Int>;
  resume_offset: Generated<Int>;
  resume_line: Generated<Int>;
  tail_fp: Uint8Array | null;
  adapter_version: Generated<Int>;
  status: Generated<string>;
  superseded_by: NInt;
  missing_since: NInt;
  last_error: NText;
  last_ingest_at: NInt;
}

export interface BlobsTable {
  id: Generated<Int>;
  hash: Uint8Array;
  codec: Int;
  raw_len: Int;
  media_type: string;
  data: Uint8Array;
  created_at: Int;
}

export interface RawChunksTable {
  file_id: Int;
  start_offset: Int;
  end_offset: Int;
  start_line: Int;
  line_count: Int;
  codec: Int;
  data: Uint8Array;
}

export interface SessionsTable extends RawCols {
  id: string;
  agent: string;
  native_id: string;
  parent_session_id: NText;
  root_session_id: string;
  parent_tool_call_id: NText;
  agent_type: NText;
  agent_name: NText;
  depth: Int;
  cwd: NText;
  git_branch: NText;
  title: NText;
  first_prompt: NText;
  model: NText;
  cli_version: NText;
  started_at: NInt;
  last_event_at: NInt;
  ended_at: NInt;
  status: string;
  turn_count: Int;
  step_count: Int;
  tool_call_count: Int;
  tool_error_count: Int;
  compaction_count: Int;
  subagent_count: Int;
  input_tokens: Int;
  cache_read_tokens: Int;
  cache_write_tokens: Int;
  output_tokens: Int;
  reasoning_tokens: Int;
  peak_context_tokens: NInt;
  last_context_tokens: NInt;
  context_window: NInt;
  revision: Int;
  adapter_version: Int;
}

export interface SessionFilesTable {
  session_id: string;
  file_id: Int;
  ord: Int;
}

export interface SessionLinksTable {
  parent_session_id: string;
  child_session_id: string;
  kind: string;
  via_tool_call_id: NText;
  meta: NText;
}

export interface RequestHeadersTable {
  id: Generated<Int>;
  hash: Uint8Array;
  system_blob_id: NInt;
  tools_blob_id: NInt;
  tool_count: NInt;
  tool_names: NText;
  model: NText;
  params: NText;
  system_tokens_est: NInt;
  tools_tokens_est: NInt;
  first_seen_at: Int;
}

export interface TurnsTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  seq: Int;
  native_id: NText;
  trigger: NText;
  started_at: NInt;
  ended_at: NInt;
  duration_ms: NInt;
  status: string;
  prompt_block_id: NInt;
  prompt_preview: NText;
  step_count: Int;
  tool_call_count: Int;
  input_tokens: Int;
  output_tokens: Int;
}

export interface StepsTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  turn_id: Int;
  seq: Int;
  seq_in_turn: Int;
  native_request_id: NText;
  model: NText;
  effort: NText;
  request_header_id: NInt;
  context_epoch: Int;
  started_at: NInt;
  ended_at: NInt;
  ttft_ms: NInt;
  stop_reason: NText;
  error: NText;
  input_tokens: NInt;
  cache_read_tokens: NInt;
  cache_write_tokens: NInt;
  output_tokens: NInt;
  reasoning_tokens: NInt;
  context_tokens: NInt;
  usage_source: NText;
}

export interface ContentBlocksTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  turn_id: NInt;
  step_id: NInt;
  seq: Int;
  role: string;
  kind: string;
  text: NText;
  blob_id: NInt;
  byte_len: Int;
  tokens_est: NInt;
  flags: Int;
}

export interface ToolCallsTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  turn_id: Int;
  step_id: Int;
  seq: Int;
  native_call_id: string;
  name: string;
  kind: NText;
  input_json: NText;
  input_blob_id: NInt;
  input_summary: NText;
  output_preview: NText;
  output_blob_id: NInt;
  output_bytes: NInt;
  output_block_id: NInt;
  status: string;
  exit_code: NInt;
  started_at: NInt;
  ended_at: NInt;
  duration_ms: NInt;
  subagent_session_id: NText;
  extra_preview: NText;
  extra_blob_id: NInt;
  extra_bytes: NInt;
  result_raw_line: NInt;
  result_raw_offset: NInt;
  result_raw_len: NInt;
}

export interface HookRunsTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  seq: Int;
  turn_id: NInt;
  step_id: NInt;
  tool_call_id: NText;
  event: string;
  hook_command: NText;
  decision: NText;
  exit_code: NInt;
  duration_ms: NInt;
  stdout_blob_id: NInt;
  stderr_blob_id: NInt;
  preview: NText;
  at: NInt;
}

export interface CompactionsTable extends RawCols {
  id: Generated<Int>;
  session_id: string;
  seq: Int;
  trigger: NText;
  at: NInt;
  duration_ms: NInt;
  after_step_seq: NInt;
  before_step_seq: NInt;
  epoch_before: Int;
  epoch_after: Int;
  pre_tokens: NInt;
  post_tokens: NInt;
  shadow_from_item_seq: NInt;
  shadow_to_item_seq: NInt;
  summary_block_id: NInt;
  kept_refs: NText;
  call_input_tokens: NInt;
  call_output_tokens: NInt;
  call_cache_read_tokens: NInt;
  call_cache_write_tokens: NInt;
  call_reasoning_tokens: NInt;
  missing_fields: NText;
}

export interface ContextItemsTable extends RawCols {
  session_id: string;
  seq: Int;
  epoch: Int;
  block_id: NInt;
  tool_call_id: NText;
  kind: string;
  tokens_est: NInt;
  added_step_seq: Int;
  dropped_step_seq: NInt;
  dropped_by_compaction_id: NInt;
}

export interface ChangeLogTable {
  seq: Generated<Int>;
  session_id: string;
  revision: Int;
  kind: string;
  payload: string;
  at: Int;
}

export interface Database {
  schema_migrations: SchemaMigrationsTable;
  app_state: AppStateTable;
  sources: SourcesTable;
  files: FilesTable;
  blobs: BlobsTable;
  raw_chunks: RawChunksTable;
  sessions: SessionsTable;
  session_files: SessionFilesTable;
  session_links: SessionLinksTable;
  request_headers: RequestHeadersTable;
  turns: TurnsTable;
  steps: StepsTable;
  content_blocks: ContentBlocksTable;
  tool_calls: ToolCallsTable;
  hook_runs: HookRunsTable;
  compactions: CompactionsTable;
  context_items: ContextItemsTable;
  change_log: ChangeLogTable;
}
