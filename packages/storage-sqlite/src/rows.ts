/** Row ↔ entity mapping shared by the ingest and query repositories. */
import type {
  AgentKind,
  BlobRef,
  Compaction,
  CompactionTrigger,
  ContentBlock,
  ContentKind,
  ContentRole,
  ContextItem,
  ContextItemKind,
  FileCodec,
  FileRole,
  HookRun,
  RawRef,
  RequestHeader,
  SessionId,
  SessionStatus,
  SessionSummary,
  Step,
  ToolCall,
  ToolKind,
  ToolStatus,
  Turn,
  TurnStatus,
  TurnTrigger,
  Usage,
  UsageSource,
} from '@agent-observer/model';
import { claudeContextWindow } from '@agent-observer/model';
import type { FileCheckpoint, FileStatus } from '@agent-observer/storage';
import { bytesToHex } from './codec';
import type {
  BlobsTable,
  CompactionsTable,
  ContentBlocksTable,
  ContextItemsTable,
  FilesTable,
  HookRunsTable,
  RequestHeadersTable,
  SessionsTable,
  StepsTable,
  ToolCallsTable,
  TurnsTable,
} from './schema';

type Sel<T> = { [K in keyof T]: T[K] extends import('kysely').Generated<infer U> ? U : T[K] };

export type FileRow = Sel<FilesTable> & { kind: string; root_path: string; origin: string };
export type SessionRow = SessionsTable;
export type BlobMeta = Pick<BlobsTable, 'raw_len' | 'media_type'> & { hash: Uint8Array };

export function opt<K extends string, V>(key: K, v: V | null | undefined): { [P in K]?: V } {
  return (v === null || v === undefined ? {} : { [key]: v }) as { [P in K]?: V };
}

export function rawOf(r: {
  raw_file_id: number | null;
  raw_line: number | null;
  raw_offset: number | null;
  raw_len: number | null;
}): RawRef | undefined {
  if (r.raw_file_id === null || r.raw_offset === null) return undefined;
  return {
    fileId: r.raw_file_id,
    line: r.raw_line ?? 0,
    offset: r.raw_offset,
    len: r.raw_len ?? 0,
  };
}

export function rawCols(raw: RawRef | undefined): {
  raw_file_id: number | null;
  raw_line: number | null;
  raw_offset: number | null;
  raw_len: number | null;
} {
  return {
    raw_file_id: raw?.fileId ?? null,
    raw_line: raw?.line ?? null,
    raw_offset: raw?.offset ?? null,
    raw_len: raw?.len ?? null,
  };
}

export function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function fileFromRow(r: FileRow): FileCheckpoint {
  return {
    fileId: r.id,
    agent: r.kind as AgentKind,
    rootPath: r.root_path,
    imported: r.origin === 'import',
    path: r.path,
    role: r.role as FileRole,
    nativeSessionId: r.native_session_id,
    codec: r.codec as FileCodec,
    dev: r.dev,
    ino: r.ino,
    size: r.size,
    mtimeMs: r.mtime_ms,
    ctimeMs: r.ctime_ms,
    headHash: bytesToHex(r.head_hash),
    committedOffset: r.committed_offset,
    committedLine: r.committed_line,
    resumeOffset: r.resume_offset,
    resumeLine: r.resume_line,
    tailFp: bytesToHex(r.tail_fp),
    adapterVersion: r.adapter_version,
    status: r.status as FileStatus,
    supersededBy: r.superseded_by,
    missingSince: r.missing_since,
    lastError: r.last_error,
    lastIngestAt: r.last_ingest_at,
  };
}

/**
 * `minFileVersion` = the lowest `adapter_version` of the session's files (see
 * `MIN_FILE_VERSION`): a file still parsed by an older adapter, or an archive replay that has not
 * reached its last batch, makes the whole session read as outdated (design.md §5.4 step 6).
 */
export function summaryFromRow(
  r: SessionRow & { min_file_version?: number | null },
): SessionSummary {
  return {
    id: r.id as SessionId,
    agent: r.agent as AgentKind,
    cwd: r.cwd,
    startedAt: r.started_at,
    lastEventAt: r.last_event_at,
    status: r.status as SessionStatus,
    rootSessionId: r.root_session_id as SessionId,
    depth: r.depth,
    revision: r.revision,
    adapterVersion:
      r.min_file_version !== undefined && r.min_file_version !== null
        ? Math.min(r.adapter_version, r.min_file_version)
        : r.adapter_version,
    stats: {
      turnCount: r.turn_count,
      stepCount: r.step_count,
      toolCallCount: r.tool_call_count,
      toolErrorCount: r.tool_error_count,
      compactionCount: r.compaction_count,
      subagentCount: r.subagent_count,
      usage: {
        input: r.input_tokens,
        output: r.output_tokens,
        cacheRead: r.cache_read_tokens,
        cacheWrite: r.cache_write_tokens,
        reasoning: r.reasoning_tokens,
      },
      peakContextTokens: r.peak_context_tokens,
      lastContextTokens: r.last_context_tokens,
      // Claude transcripts carry no window: derived from the model id at read time (no re-import)
      contextWindow:
        r.context_window ??
        (r.agent === 'claude-code' ? claudeContextWindow(r.model, r.peak_context_tokens) : null),
    },
    ...opt('title', r.title),
    ...opt('firstPrompt', r.first_prompt),
    ...opt('model', r.model),
    ...opt('gitBranch', r.git_branch),
    ...opt('cliVersion', r.cli_version),
    ...opt('agentType', r.agent_type),
    ...opt('agentName', r.agent_name),
    ...(r.parent_session_id !== null
      ? {
          parent: {
            sessionId: r.parent_session_id as SessionId,
            ...opt('toolCallId', r.parent_tool_call_id),
          },
        }
      : {}),
  };
}

export function blobRef(m: BlobMeta | undefined): BlobRef | undefined {
  return m
    ? { hash: bytesToHex(m.hash) as string, size: m.raw_len, mediaType: m.media_type }
    : undefined;
}

export type BlobLookup = (id: number | null) => BlobRef | undefined;

export function turnFromRow(r: Sel<TurnsTable>, usage: Usage, promptBlockSeq: number | null): Turn {
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    trigger: (r.trigger ?? 'human') as TurnTrigger,
    promptPreview: r.prompt_preview,
    startedAt: r.started_at,
    status: r.status as TurnStatus,
    stepCount: r.step_count,
    toolCallCount: r.tool_call_count,
    usage,
    ...opt('nativeId', r.native_id),
    ...opt('promptBlockSeq', promptBlockSeq),
    ...opt('endedAt', r.ended_at),
    ...opt('durationMs', r.duration_ms),
    ...opt('raw', rawOf(r)),
  };
}

export function stepFromRow(r: Sel<StepsTable>, turnSeq: number, headerHash: string | null): Step {
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    turnSeq,
    seqInTurn: r.seq_in_turn,
    model: r.model,
    contextEpoch: r.context_epoch,
    usage: {
      input: r.input_tokens ?? 0,
      output: r.output_tokens ?? 0,
      cacheRead: r.cache_read_tokens ?? 0,
      cacheWrite: r.cache_write_tokens ?? 0,
      reasoning: r.reasoning_tokens ?? 0,
    },
    usageSource: (r.usage_source ?? 'missing') as UsageSource,
    contextTokens: r.context_tokens,
    startedAt: r.started_at,
    ...opt('nativeRequestId', r.native_request_id),
    ...opt('effort', r.effort),
    ...opt('requestHeaderHash', headerHash),
    ...opt('ttftMs', r.ttft_ms),
    ...opt('endedAt', r.ended_at),
    ...opt('stopReason', r.stop_reason),
    ...opt('error', r.error),
    ...opt('raw', rawOf(r)),
  };
}

export function blockFromRow(
  r: Sel<ContentBlocksTable>,
  turnSeq: number | null,
  stepSeq: number | null,
  blob: BlobLookup,
): ContentBlock {
  const ref = blob(r.blob_id);
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    role: r.role as ContentRole,
    kind: r.kind as ContentKind,
    content: { text: r.text, byteLen: r.byte_len, ...opt('blob', ref) },
    flags: r.flags,
    ...opt('turnSeq', turnSeq),
    ...opt('stepSeq', stepSeq),
    ...opt('tokensEst', r.tokens_est),
    ...opt('raw', rawOf(r)),
  };
}

export function toolFromRow(
  r: Sel<ToolCallsTable>,
  turnSeq: number,
  stepSeq: number,
  outputBlockSeq: number | null,
  blob: BlobLookup,
  linkedSubagent: string | null,
): ToolCall {
  const outBlob = blob(r.output_blob_id);
  const extraBlob = blob(r.extra_blob_id);
  const resultRaw =
    r.result_raw_offset !== null && r.raw_file_id !== null
      ? {
          fileId: r.raw_file_id,
          line: r.result_raw_line ?? 0,
          offset: r.result_raw_offset,
          len: r.result_raw_len ?? 0,
        }
      : undefined;
  const hasOutput = r.output_preview !== null || outBlob !== undefined || r.output_bytes !== null;
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    turnSeq,
    stepSeq,
    nativeCallId: r.native_call_id,
    name: r.name,
    kind: (r.kind ?? 'builtin') as ToolKind,
    input: r.input_json === null ? null : parseJson(r.input_json),
    output: hasOutput
      ? { text: r.output_preview, byteLen: r.output_bytes ?? 0, ...opt('blob', outBlob) }
      : null,
    status: r.status as ToolStatus,
    ...opt('inputBlob', blob(r.input_blob_id)),
    ...opt('inputSummary', r.input_summary),
    ...opt('outputBlockSeq', outputBlockSeq),
    ...opt('exitCode', r.exit_code),
    ...opt('startedAt', r.started_at),
    ...opt('endedAt', r.ended_at),
    ...opt('durationMs', r.duration_ms),
    ...opt('subagentSessionId', (r.subagent_session_id ?? linkedSubagent) as SessionId | null),
    ...(r.extra_preview !== null || extraBlob !== undefined
      ? {
          extra: {
            text: r.extra_preview,
            byteLen: r.extra_bytes ?? 0,
            ...opt('blob', extraBlob),
          },
        }
      : {}),
    ...opt('raw', rawOf(r)),
    ...opt('resultRaw', resultRaw),
  };
}

export function hookFromRow(
  r: Sel<HookRunsTable>,
  turnSeq: number | null,
  stepSeq: number | null,
  blob: BlobLookup,
): HookRun {
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    event: r.event,
    ...opt('turnSeq', turnSeq),
    ...opt('stepSeq', stepSeq),
    ...opt('command', r.hook_command),
    ...opt('decision', r.decision),
    ...opt('exitCode', r.exit_code),
    ...opt('durationMs', r.duration_ms),
    ...opt('stdout', blob(r.stdout_blob_id)),
    ...opt('stderr', blob(r.stderr_blob_id)),
    ...opt('preview', r.preview),
    ...opt('toolCallId', r.tool_call_id),
    ...opt('at', r.at),
    ...opt('raw', rawOf(r)),
  };
}

export function compactionFromRow(
  r: Sel<CompactionsTable>,
  summaryBlockSeq: number | null,
): Compaction {
  const hasCallUsage =
    r.call_input_tokens !== null ||
    r.call_output_tokens !== null ||
    r.call_cache_read_tokens !== null ||
    r.call_cache_write_tokens !== null;
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    trigger: (r.trigger ?? 'unknown') as CompactionTrigger,
    at: r.at,
    epochBefore: r.epoch_before,
    epochAfter: r.epoch_after,
    keptRefs: (parseJson(r.kept_refs) as Compaction['keptRefs'] | undefined) ?? [],
    missing: (parseJson(r.missing_fields) as Compaction['missing'] | undefined) ?? [],
    ...opt('durationMs', r.duration_ms),
    ...opt('afterStepSeq', r.after_step_seq),
    ...opt('beforeStepSeq', r.before_step_seq),
    ...opt('preTokens', r.pre_tokens),
    ...opt('postTokens', r.post_tokens),
    ...(r.shadow_from_item_seq !== null && r.shadow_to_item_seq !== null
      ? { shadowed: { fromItemSeq: r.shadow_from_item_seq, toItemSeq: r.shadow_to_item_seq } }
      : {}),
    ...opt('summaryBlockSeq', summaryBlockSeq),
    ...(hasCallUsage
      ? {
          callUsage: {
            input: r.call_input_tokens ?? 0,
            output: r.call_output_tokens ?? 0,
            cacheRead: r.call_cache_read_tokens ?? 0,
            cacheWrite: r.call_cache_write_tokens ?? 0,
            reasoning: r.call_reasoning_tokens ?? 0,
          },
        }
      : {}),
    ...opt('raw', rawOf(r)),
  };
}

export function headerFromRow(r: Sel<RequestHeadersTable>, blob: BlobLookup): RequestHeader {
  return {
    hash: bytesToHex(r.hash) as string,
    toolNames: (parseJson(r.tool_names) as string[] | undefined) ?? [],
    params: (parseJson(r.params) as Record<string, unknown> | undefined) ?? {},
    model: r.model,
    firstSeenAt: r.first_seen_at,
    ...opt('system', blob(r.system_blob_id)),
    ...opt('tools', blob(r.tools_blob_id)),
    ...opt('systemTokensEst', r.system_tokens_est),
    ...opt('toolsTokensEst', r.tools_tokens_est),
  };
}

export function contextItemFromRow(
  r: Sel<ContextItemsTable>,
  blockSeq: number | null,
  droppedByCompactionSeq: number | null,
): ContextItem {
  return {
    sessionId: r.session_id as SessionId,
    seq: r.seq,
    epoch: r.epoch,
    kind: r.kind as ContextItemKind,
    addedStepSeq: r.added_step_seq,
    ...opt('blockSeq', blockSeq),
    ...opt('toolCallId', r.tool_call_id),
    ...opt('tokensEst', r.tokens_est),
    ...opt('droppedStepSeq', r.dropped_step_seq),
    ...opt('droppedByCompactionSeq', droppedByCompactionSeq),
    ...opt('raw', rawOf(r)),
  };
}
