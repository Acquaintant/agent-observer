/** Small, typed API payloads for the component tests (shapes from @agent-observer/model). */
import type {
  CompactionDetail,
  ContentBlock,
  ContextCurve,
  ContextItem,
  SearchResponse,
  SessionId,
  SessionNode,
  SessionSummary,
} from '@agent-observer/model';

export const SID = 'claude:00000000-0000-4000-8000-000000000001' as SessionId;

export function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: SID,
    agent: 'claude-code',
    cwd: '/work/demo',
    title: 'Demo session',
    model: 'claude-sonnet-4-5-20250929',
    startedAt: 1_760_000_000_000,
    lastEventAt: 1_760_000_600_000,
    status: 'ended',
    rootSessionId: SID,
    depth: 0,
    revision: 3,
    adapterVersion: 1,
    stats: {
      turnCount: 2,
      stepCount: 4,
      toolCallCount: 1,
      toolErrorCount: 0,
      compactionCount: 1,
      subagentCount: 0,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      peakContextTokens: 160_000,
      lastContextTokens: 30_000,
      contextWindow: 200_000,
    },
    ...over,
  };
}

export const tree: SessionNode[] = [{ session: summary() }];

export const curve: ContextCurve = {
  points: [
    { stepSeq: 0, turnSeq: 0, contextTokens: 40_000, outputTokens: 100, epoch: 0, at: 1 },
    { stepSeq: 1, turnSeq: 0, contextTokens: 120_000, outputTokens: 100, epoch: 0, at: 2 },
    {
      stepSeq: 2,
      turnSeq: 1,
      contextTokens: 160_000,
      outputTokens: 100,
      epoch: 0,
      at: 3,
      compactionSeqs: [0],
    },
    { stepSeq: 3, turnSeq: 1, contextTokens: 30_000, outputTokens: 100, epoch: 1, at: 4 },
  ],
  compactions: [
    {
      seq: 0,
      trigger: 'auto',
      at: 3,
      epochBefore: 0,
      epochAfter: 1,
      afterStepSeq: 2,
      beforeStepSeq: 3,
      preTokens: 160_000,
      postTokens: 12_000,
    },
  ],
  contextItemCount: 6,
};

function block(seq: number, text: string, over: Partial<ContentBlock> = {}): ContentBlock {
  return {
    sessionId: SID,
    seq,
    turnSeq: 0,
    stepSeq: 0,
    role: 'assistant',
    kind: 'text',
    content: { text, byteLen: new TextEncoder().encode(text).length },
    flags: 0,
    ...over,
  };
}

function item(seq: number, epoch: number, blockSeq: number, over: Partial<ContextItem> = {}) {
  return {
    sessionId: SID,
    seq,
    epoch,
    blockSeq,
    kind: 'message',
    tokensEst: 1000,
    addedStepSeq: 0,
    ...over,
  } satisfies ContextItem;
}

const blocks = [
  block(0, 'please refactor the parser'),
  block(1, 'I will start with the tokenizer'),
  block(2, 'Summary: the parser was refactored', { kind: 'summary' }),
];

export const compaction: CompactionDetail = {
  compaction: {
    sessionId: SID,
    seq: 0,
    trigger: 'auto',
    at: 3,
    durationMs: 31_000,
    afterStepSeq: 2,
    beforeStepSeq: 3,
    epochBefore: 0,
    epochAfter: 1,
    preTokens: 160_000,
    postTokens: 12_000,
    keptRefs: [],
    summaryBlockSeq: 2,
    missing: ['prompt'],
  },
  summary: blocks[2] as ContentBlock,
  shadowedItems: [
    item(0, 0, 0, { droppedStepSeq: 3, droppedByCompactionSeq: 0 }),
    item(1, 0, 1, { droppedStepSeq: 3, droppedByCompactionSeq: 0 }),
  ],
  keptItems: [],
  before: {
    sessionId: SID,
    stepSeq: 2,
    epoch: 0,
    items: [item(0, 0, 0), item(1, 0, 1)],
    blocks: blocks.slice(0, 2),
    headerTokensEst: 500,
    tokensEst: 2000,
    reportedTokens: 160_000,
  },
  after: {
    sessionId: SID,
    stepSeq: 3,
    epoch: 1,
    items: [item(2, 1, 2, { kind: 'summary', addedStepSeq: 3 })],
    blocks: [blocks[2] as ContentBlock],
    headerTokensEst: 500,
    tokensEst: 1000,
    reportedTokens: 30_000,
  },
};

export function searchPage(cursor: string | null, n: number, from = 0): SearchResponse {
  return {
    hits: Array.from({ length: n }, (_, i) => ({
      sessionId: SID,
      kind: i % 2 === 0 ? ('block' as const) : ('tool_call' as const),
      ref: from + i,
      turnSeq: 0,
      stepSeq: from + i,
      snippet: `…parser hit ${from + i}…`,
      at: 1_760_000_000_000,
      cursor: `c${from + i}`,
    })),
    sessions: [summary()],
    nextCursor: cursor,
  };
}
