# agent-observer 设计方案（v1）

## 1. 目标与范围

**目标**：在本机观测 Claude Code 和 Codex 的执行过程，能看到每一轮、每一步的细节、工具调用、子 agent，以及上下文压缩的完整经过。

**已确定的决策**

| # | 决策 |
|---|---|
| Q1 | 个人本地工具，代码按开源标准写 |
| Q2 | 支持实时跟随，也支持事后回放 |
| Q3 | 压缩信息四项都要：触发、被压掉的内容、提示词与摘要、压缩前后对比。拿不到的部分在界面上明确标注 |
| Q4 | 子 agent 作为嵌套步骤显示，可以展开 |
| Q5 | Claude Code 和 Codex 转换成同一套数据模型，可以随时查看原始记录 |
| Q6 | 只借鉴 deepseek-harness 的设计，代码自己实现 |
| Q7 | TypeScript 全栈：Node 后端加 React/Vite 前端 |
| Q8 | v1 只读本地文件；v2 再接 Claude 的原始请求记录（`OTEL_LOG_RAW_API_BODIES`）和 Codex 的模型请求 hook |
| Q9 | 使用数据库，存储会话列表和完整的会话链路 |
| Q10 | 命令名 `agent-observer`，默认端口 3090 |
| Q11 | 测试数据取自本机真实会话，用脚本脱敏后提交进仓库 |
| Q12 | Claude Code 存原始行和完整内容；Codex 只存完整内容，查看原始记录时回源文件读 |
| Q13 | 本地数据库位于 `~/.agent-observer/observer.db` |
| Q14 | 只在服务运行时导入；最旧的 Claude transcript 离 30 天清理期限不足 7 天时，界面顶部提醒 |
| Q15 | 结构和统计永久保留；超过 180 天或超出大小上限的会话，删掉大块内容和全文索引（天数和上限可配置） |
| Q16 | 不修改用户的 Claude Code 配置 |
| Q17 | 远端数据库：v1 先把接口留好 |
| Q18 | 存储抽象之下提供两种实现：本地 SQLite（默认）和远端数据库（配置连接串后切换） |
| Q19 | 远端数据库用 PostgreSQL |
| Q20 | 抽象方式：按业务定义的仓储接口，方言差异用 Kysely 处理 |
| Q21 | 大块内容先存数据库，存储方式单独做成接口，以后可以换成对象存储 |
| Q22 | 只在写入远端时做密钥脱敏，本地保存原文；v1 先在接口里留好位置 |
| Q23 | v1 只实现 SQLite；接口按 PostgreSQL 也能实现的标准设计，写一套和数据库无关的契约测试，建表用 Kysely migration |

**不做的事（v1）**：HTTP 代理、PostgreSQL 实现、多人共享、评分与评估、修改或控制 agent 的运行。

## 2. 整体架构

```
 ~/.claude/projects/**.jsonl        ~/.codex/sessions/**/rollout-*.jsonl(.zst)
            │                       ~/.codex/archived_sessions/**
            ▼                                   ▼
   ┌──────────────────────────────────────────────────┐
   │ Source 层：发现会话文件 + 按字节偏移增量读取       │
   └──────────────────────────────────────────────────┘
            │ 原始行 (RawRecord: file, line, offset, json)
            ▼
   ┌───────────────────┐        ┌───────────────────┐
   │ claude-code 适配器 │        │   codex 适配器     │
   └───────────────────┘        └───────────────────┘
            │ 统一事件 (ObsEvent)
            ▼
   ┌──────────────────────────────────────────────────┐
   │ Ingest：把事件组织成 Session → Turn → Step 树，    │
   │ 累加统计，按批写库（worker_thread，唯一写入方）    │
   └──────────────────────────────────────────────────┘
            │ 仓储接口：IngestRepository / BlobStore
            ▼
   ┌──────────────────────────────────────────────────┐
   │ Storage：SQLite 实现（v1）│ PostgreSQL 实现（以后） │
   └──────────────────────────────────────────────────┘
            │ 仓储接口：QueryRepository        ▲ 写入提交后通知
            ▼                                  │
   ┌──────────────────────────────────────────────────┐
   │ Server：HTTP API + SSE 推送（只监听 127.0.0.1）   │
   └──────────────────────────────────────────────────┘
            │
            ▼
   ┌──────────────────────────────────────────────────┐
   │ Web UI：会话列表 / Trajectory 视图 / 详情面板     │
   └──────────────────────────────────────────────────┘
```

**仓库结构**（pnpm monorepo）

```
packages/
  model/                统一数据模型的类型和 ObsEvent 定义（纯类型，不依赖 IO）
  source/               会话文件发现、增量读取、.zst 解压、文件改写/迁移识别
  adapter-claude-code/
  adapter-codex/
  ingest/               事件 → 实体树、统计累加、检查点；只依赖仓储接口
  storage/              仓储接口、BlobStore 接口、Redactor 接口、契约测试
  storage-sqlite/       SQLite 实现（node:sqlite + Kysely）
  server/               HTTP API + SSE
apps/
  web/                  React + Vite
  cli/                  `agent-observer` 命令：启动服务并打开浏览器
fixtures/               脱敏后的样例会话
scripts/                fixture 收集与脱敏脚本
```

## 3. 统一数据模型

借鉴 deepseek-harness 的做法：**先把原始记录转成一条只追加的统一事件流，再由事件组织出树结构**。适配器只负责翻译，不负责组织结构；树怎么搭由 ingest 统一处理。这样两种 agent 共用同一套逻辑和界面。

### 3.1 实体

```ts
Session {
  id;                                   // 'claude:<uuid>' | 'codex:<uuid>' | 'claude:<uuid>/agent-<id>'
  agent: 'claude-code' | 'codex'; cwd; gitBranch?; title?; firstPrompt?;
  model?; cliVersion?; startedAt; lastEventAt; endedAt?;
  status: 'live' | 'idle' | 'ended' | 'source_missing' | 'pruned';
  parent?: { sessionId; toolCallId };   // 子 agent 指向父会话中发起它的那次调用
  rootSessionId; depth;
  stats: SessionStats;                  // 轮数、步数、工具调用数、错误数、压缩次数、各类 token、峰值上下文
}

Turn {                                  // 一轮 = 一次用户（或系统）输入到 agent 停下
  seq; trigger: 'human' | 'queued' | 'system' | 'subagent';
  promptPreview; startedAt; endedAt?;
  status: 'open' | 'completed' | 'interrupted' | 'error';
}

Step {                                  // 一步 = 一次模型请求和它的响应
  seq; seqInTurn; nativeRequestId?; model; effort?;
  requestHeaderHash?;                   // 指向去重后的系统提示词 + 工具定义快照（RequestHeader.hash）
  contextEpoch;                         // 每次压缩加 1
  usage: Usage; contextTokens;          // 本次请求的上下文 token 数，用于画曲线
  ttftMs?; startedAt; endedAt?; stopReason?; error?;
}

ContentBlock {                          // 消息内容：text / thinking / reasoning / tool_use / tool_result / image / attachment / summary / meta
  seq; role; kind; text | preview + blobRef; flags;   // flags：meta、synthetic、encrypted、compact_summary、sidechain
}

ToolCall {
  nativeCallId; name; kind: 'builtin' | 'mcp' | 'custom' | 'shell' | 'subagent';
  input; output: preview + blobRef;
  status: 'pending' | 'ok' | 'error' | 'denied' | 'interrupted';
  exitCode?; durationMs?; subagentSessionId?;
}

HookRun { event; command; decision?; exitCode; durationMs; stdout/stderr: blobRef; toolCallId? }

Compaction {
  seq; trigger: 'auto' | 'manual' | 'overflow' | 'unknown'; at; durationMs?;
  afterStepSeq; beforeStepSeq; epochBefore; epochAfter;
  preTokens?; postTokens?;
  shadowed: { fromItemSeq; toItemSeq }; // 被压掉的上下文范围（原始数据不删，只标记）
  keptRefs;                             // 原样保留到新上下文的内容
  summaryBlockSeq?;                     // Claude：摘要原文；Codex：标记为 encrypted
  callUsage?;                           // 压缩调用本身的 token（Codex 可以关联到）
  missing: ('prompt' | 'summary' | 'rawOutput' | 'callUsage' | 'tokens' | ...)[];  // 界面据此标注"未记录"
}

ContextItem {                           // 上下文窗口模型：每条内容在哪一步进入、哪一步被移出
  seq; epoch; blockSeq | toolCallId; kind; tokensEst;
  addedStepSeq; droppedStepSeq?; droppedByCompactionSeq?;
}

RequestHeader { hash; system: blobRef; tools: blobRef; toolNames; params; model }   // 按 hash 去重

Usage { input; output; cacheRead; cacheWrite; reasoning }   // input 是未命中缓存的输入 token；OpenAI 风格的 usage 由适配器减去 cached tokens

RawRef { fileId; line; offset; len }    // 每个实体都带，界面可以一键跳到原始 JSON
```

实体的对外 ID（`/api/turns/:id`、`/api/compactions/:id` 等使用）是 `<sessionId>#<类型字母><seq>`，类型字母为 `t`（轮）、`s`（步）、`b`（内容块）、`c`（工具调用）、`k`（压缩）、`x`（上下文条目），例如 `claude:<uuid>#t3`；RequestHeader 用 sha256 hex。

### 3.2 统一事件（ObsEvent）

`session/start`、`turn/start`、`step/start`、`step/output`、`step/usage`、`tool/call`、`tool/result`、`hook/run`、`request/header`、`compaction/start`、`compaction/summary`、`compaction/end`、`subagent/link`、`turn/end`、`unknown`

每条事件都带 `time` 和 `raw: RawRef`。适配器碰到不认识的记录就输出 `unknown`，内容原样保留。agent 升级后出现新的记录类型时，界面照样能显示，不会丢数据。

## 4. 适配器映射

### 4.1 Claude Code

| 原始记录 | 统一事件 |
|---|---|
| 带 `promptSource` 的 `user` | `turn/start` |
| `system/turn_duration` | `turn/end`（带 durationMs） |
| `assistant`，按 `message.id` 分组，内容块按到达顺序（同一消息的行按 `apiBlockIndex` 依次写出；块的 seq 一经提交就不再改，所以不按 `apiBlockIndex` 重排） | 一个 Step 的 `step/output`、`step/usage` |
| `assistant.requestRef` → `api-request` + `api-request-shape` | `request/header`，以及消息链 base/keep/tail |
| `tool_use` 块 / `user.tool_result` + `toolUseResult` | `tool/call` / `tool/result` |
| `attachment.hook_success` | `hook/run` |
| `<session>/subagents/agent-*.jsonl` + `.meta.json.toolUseId` | 子会话 + `subagent/link` |
| `system/compact_boundary` | `compaction/start`，带 trigger、preTokens、postTokens、durationMs、保留的消息 |
| 随后的 `user.isCompactSummary` | `compaction/summary`（摘要原文） |
| 压缩之后重新注入的 attachments | 压缩后上下文的一部分 |
| `logicalParentUuid` 之前的事件 | `shadowed` 范围 |

缺失项：`prompt`、`rawOutput`、`callUsage`。

### 4.2 Codex

| 原始记录 | 统一事件 |
|---|---|
| `session_meta` | `session/start`；`base_instructions` 和 `additional_tools` 组成首个 `request/header` |
| `event_msg.task_started` / `task_complete` / `turn_aborted` | `turn/start` / `turn/end`（带 duration_ms、time_to_first_token_ms） |
| 按 `token_usage_record.response_id` 切分 | Step 边界和 usage |
| `response_item.message` / `reasoning` | `step/output`（推理没有 summary 时标为 encrypted） |
| `function_call`、`custom_tool_call` 及其 `*_output`；`item_completed` 补充耗时和退出码 | `tool/call` / `tool/result`（两处重复的输出靠 blob 去重） |
| `parent_thread_id`、`forked_from_*`；`collaboration.spawn_agent` | 子会话 + `subagent/link` |
| `compacted` | `compaction/*`：`replacement_history` 作为压缩后的上下文；用 `compaction_response_id` 关联到对应的 token_usage_record，得到压缩调用的 usage |
| `*.jsonl.zst`（`sessions/` 和 `archived_sessions/`） | 流式解压后走同一个适配器 |

缺失项：`prompt`、`summary`（加密）、`rawOutput`。

### 4.3 版本适配

两个 agent 的格式都在快速变化（Codex 的样本覆盖 0.145 到 0.166）。适配器按"字段存在就用"的原则写，不按版本号分支。每个适配器有一个 `ADAPTER_VERSION`，解析规则变化时加 1，已导入的会话会自动重建（见 5.5）。每个适配器都有 fixture 测试，用脱敏后的真实样本。

## 5. 存储

### 5.1 分层与接口

业务代码（ingest、server）只依赖 `packages/storage` 里的接口，不出现任何 SQL 方言。

```ts
interface Storage {
  ingest: IngestRepository;
  query: QueryRepository;
  blobs: BlobStore;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

interface IngestRepository {
  getFileCheckpoint(path): Promise<FileCheckpoint | null>;
  ensureFile(file): Promise<FileCheckpoint>;  // 没有记录时创建 files 行，返回 fileId
  listFiles(filter): Promise<FileCheckpoint[]>;
  // 一批数据和检查点在同一个事务里提交；返回本批变化，供 SSE 推送。
  // batch.truncateFrom 有值时，先在同一事务里执行 truncateDerived(fileId, truncateFrom)，
  // 这样从 resume_offset 重新解析时，读者不会看到删了一半的状态
  commitBatch(batch: IngestBatch): Promise<ChangeSet>;
  // 删除某个文件 resumeOffset 之后的派生数据（重新解析最后一个未结束的轮之前调用）
  // 同一事务内按剩余的行重算受影响会话的统计（stats），避免重新提交时重复累加
  truncateDerived(fileId, fromOffset): Promise<void>;
  // 同样重置并重算会话统计。会话有任何源文件处于 missing 时抛 SourceMissingError、什么都不改
  // （见 §5.4.6）。raw_chunks 保留；opts.discardRawOf 指定的文件（被改写的文件）的 raw_chunks
  // 在同一事务里删掉
  rebuildSession(sessionId, opts?: { discardRawOf?: fileId }): Promise<void>;
  markFileMissing(fileId): Promise<void>;
  // 文件没变、但进程状态变了（例如 CLI 退出）时更新会话的 live / idle / ended；
  // 只给状态真正变化的会话加 revision，返回这些变化
  setSessionStatus(sessionIds, status): Promise<ChangeSet>;
  markFileSuperseded(oldFileId, newFileId): Promise<void>;
  // 只有 Claude 来源会调用。低于该文件已存档末尾的字节跳过（重建后的重新导入不会重复存档）；
  // 紧接在一个小的最后块之后的块并入该块，直到约 512 KiB
  putRawChunk(chunk): Promise<void>;
  prune(policy: RetentionPolicy): Promise<PruneReport>;
}

interface QueryRepository {
  // 按最后事件时间倒序；page.cursor 用 model 的 sessionCursor() / parseSessionCursor()（"lastEventAt|id"），
  // 无法解析的 cursor 抛 InvalidArgumentError。只返回真正导入过的会话（见下文"占位会话"）
  listSessions(filter, page): Promise<SessionSummary[]>;
  searchSessions(text, filter, page): Promise<SearchHit[]>;
  getSessionTree(rootSessionId): Promise<SessionNode[]>;    // 主会话 + 所有子 agent
  getTurns(sessionId): Promise<Turn[]>;
  getTurnDetail(turnId): Promise<TurnDetail>;               // 步、内容块（预览）、工具调用、hook
  getContextCurve(sessionId): Promise<CurvePoint[]>;        // 每一步的上下文 token + 压缩标记
  getCompaction(compactionId): Promise<CompactionDetail>;
  getContextAt(sessionId, stepSeq): Promise<ContextSnapshot>;
  getRequestHeader(id): Promise<RequestHeader>;
  diffRequestHeaders(a, b): Promise<HeaderDiff>;
  getRaw(ref: RawRef): Promise<string | null>;               // 源文件或 raw_chunks；都没有时返回 null
  changesSince(changeSeq): Promise<Change[] | 'resync'>;
  // 导入时从账号字段学到的值（IngestBatch.privateValues 的并集，存在 app_state）；
  // 只给 server 做输出脱敏，绝不经 API 返回
  privateValues(): Promise<string[]>;
}

interface BlobStore {                                        // 以后可以换成对象存储
  put(bytes, mediaType): Promise<BlobRef>;                   // 按 sha256 去重、按需 zstd 压缩
  get(ref): Promise<Uint8Array>;
  sweepUnreferenced(): Promise<number>;
}

interface Redactor {                                         // 写入远端前使用；本地实现为直通
  redact(text): string;
}
```

**实现约束**（保证以后的 PostgreSQL 实现能对上）：
- 所有普通查询用 Kysely 写；全文检索、上下文曲线这类关键查询允许每个实现各写一份最优 SQL。
- 建表和迁移用 Kysely migration。只使用两边都有的类型：整数、文本、二进制、JSON 存为文本。迁移是 Kysely 的 `Migration` 对象，由实现自己的小 runner 执行（不用 Kysely 的 Migrator）：检查版本、执行所有待办迁移、写 `schema_migrations` 都在同一个 `BEGIN IMMEDIATE` 事务里。
- **占位会话**：一个会话在自己的文件导入之前就被引用（例如主会话先提到某个子 agent，或子 agent 文件先于主文件导入）时，先写一行 `adapter_version = 0` 的占位 `sessions` 行，让外键和 `session_links` 成立；它的文件导入时被正常的 upsert 覆盖。`listSessions` 和 `setSessionStatus` 忽略占位行。
- 只有行真的变化时才增加会话的 `revision`、写 `change_log`：只更新检查点的批次（追加了半行、只改了 mtime）不算变化。
- 主键使用确定性的业务 ID（会话 ID、`(session_id, seq)`、`native_call_id`），不依赖自增 ID 的值，这样重复导入是幂等的。
- 时间统一存毫秒级 epoch 整数。
- `packages/storage` 提供一套契约测试：提交一组黄金 IngestBatch 数据（由 ingest 的测试从 fixture 生成，存放在 `contract/data/`）后，断言各个查询的结果。SQLite 实现必须通过；以后的 PostgreSQL 实现跑同一套测试。
  - 黄金数据的格式由 `packages/storage/src/golden.ts` 定义（`GoldenData`：文件登记、一次性导入的批次 `single`、分多次追加导入的批次 `chunked`、若干原始行样本 `rawSamples`），每个 fixture 一个 `<agent>-<fixture>.json.gz`；字节内容编码成 `{"$utf8"}` / `{"$b64"}`。批次里不带 `rawChunks`（那只是 fixture 的原样拷贝），原始行存档用 `rawSamples` + `putRawChunk` 测。`UPDATE_GOLDEN=1` 重新生成，`packages/ingest/test/golden.test.ts` 检查它和当前的适配器、组装器一致。
- M1 中 `searchSessions` 用 LIKE 扫描（FTS5 索引 `search_docs` 已建表，M4 开始写入），`getCompaction` 只返回压缩记录和摘要块，`getContextAt` 和 `prune` 抛出"尚未实现"错误（分别在 M2、M4 实现）。

### 5.2 SQLite 实现（v1）

- **驱动**：Node 内置的 `node:sqlite`。本机 Node 24.22.1，不需要原生编译；内置 SQLite 3.53.4 支持 FTS5、trigram 分词、JSON 函数、STRICT 表和 WAL。Kysely 通过一个轻量的 dialect 适配它。备选驱动是 better-sqlite3。
- **文件**：`~/.agent-observer/observer.db`，以 `0600` 权限创建。
- **PRAGMA**：
  - 只在建库时设一次：`page_size=8192`、`auto_vacuum=INCREMENTAL`
  - 每次打开时设：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、`temp_store=MEMORY`
  - 用 `application_id` 识别这是 agent-observer 的数据库；检查 schema 版本放在 `BEGIN IMMEDIATE` 事务里做
- **连接**：导入跑在一个 `worker_thread` 里，用唯一的写连接；HTTP 和 SSE 用一个只读连接。WAL 模式下读写互不阻塞。同一个数据库同时只允许一个写进程（`serve`、`ingest --once`、`rebuild`），由数据库旁边的锁文件保证，见 architecture.md §4。
- **迁移**：`migrations/` 里每个迁移是一个 Kysely `Migration` 对象；`migrateToLatest()` 先做只读的快速检查（已是最新就直接返回），否则在一个 `BEGIN IMMEDIATE` 事务里重新检查版本、依次执行待办迁移、写 `schema_migrations`。比本程序新的版本或别的程序的数据库直接拒绝，不做任何修改。

### 5.3 表结构

分两层：**存档层**在重建时不会动；**派生层**可以从存档层或源文件重建。完整 DDL 见 `docs/schema.sql`。

| 层 | 表 | 内容 |
|---|---|---|
| 元数据 | `schema_migrations`、`app_state` | 迁移记录、派生层版本、最后一条变化的序号 |
| 存档 | `sources` | 两个来源（claude / codex）及各自的存档策略 |
| 存档 | `files` | 每个源文件的导入进度：`committed_offset`、`resume_offset`、文件头 hash 和尾部指纹（用来发现改写）、`adapter_version`、状态（active / missing / superseded） |
| 存档 | `blobs` | 按 sha256 去重的大块内容，zstd 压缩（能省 10% 以上才压缩） |
| 存档 | `raw_chunks` | 原始行压缩后分块存储，每块约 512 KiB。只有 Claude 来源写入 |
| 派生 | `sessions` | 会话列表，统计在导入时累加好；`root_session_id` 让整棵子 agent 树一次查出 |
| 派生 | `session_files`、`session_links` | 会话由哪些文件组成；会话之间的关系（子 agent、spawn、resume、fork） |
| 派生 | `turns`、`steps`、`content_blocks`、`tool_calls`、`hook_runs` | 具体的会话链路 |
| 派生 | `request_headers` | 去重后的系统提示词和工具定义快照 |
| 派生 | `compactions`、`context_items` | 压缩事件；上下文窗口模型 |
| 派生 | `search_docs` | FTS5 全文索引（trigram，支持中文和代码片段） |
| 派生 | `change_log` | 变化流水，用于 SSE 断线重连后补发，只保留最近约 1 万条 |

**大块内容**：不超过 2 KiB 的文本直接存在行里；更大的存进 `blobs`，行里只留 512 字符的预览。列表和树查询不会碰 `blobs`，详情面板点开时才去取。

**存档策略**：
- **Claude Code**：存原始行（`raw_chunks`）和解析后的完整内容。源文件被删后，会话状态改为 `source_missing`，数据全部保留，原始 JSON 从 `raw_chunks` 读。
- **Codex**：只存解析后的完整内容，查看原始 JSON 时回源文件读。源文件不在时显示"原始记录不可用"。

### 5.4 增量导入

1. **发现**：用 `fs.watch` 监听两个根目录，同时每 2–5 秒轮询一次 stat 兜底（macOS 的文件事件可能被合并或漏掉）。对比每个文件的 `(dev, ino, size, mtime, ctime)` 和 `files` 表中的记录；都相同就直接跳过，不读文件、不算 hash（ctime 让只改了权限的文件也会被重试，例如修好了权限的出错文件）。导入出错的文件在每次进程启动后重试一次，之后只在 stat 变化后才重试。`.meta.json` 按 stat 缓存，不变就不重读。新增的内容里没有完整的一行（只追加了半行，或只改了 mtime）时只记下新的 stat，不重新解析。
2. **读取**：从 `resume_offset` 读到文件末尾，每次读 1–4 MiB，只处理到最后一个换行符为止，没写完的半行留到下次再读。缓冲区按需扩容，以容纳最长 6.4 MB 的单行。`.zst` 文件不会被追加，一次性流式解压即可，RawRef 的偏移指解压后的位置。
3. **从安全点重新解析**：一个 Step 会跨多行记录，一轮要等后面的记录出现才知道是否结束。所以检查点存两个偏移：`committed_offset` 是已读到的位置，`resume_offset` 是最早一个还没结束的轮的起点。导入进程内缓存每个文件的解析器状态：上次 `flush()` 没有产出事件（Claude Code 总是如此）时，缓存停在 `committed_offset`，追加的内容直接从那里接着解析，不删数据、不重放。没有缓存（冷启动、重启）或 `flush()` 产出过事件时，先删掉 `resume_offset` 之后的派生数据，再从那里重新解析写入。因为 ID 是确定性的，重复解析结果不变。CRLF 行尾也支持：每条记录带下一行的偏移（`nextOffset`），`resume_offset` 不会差一个字节。
4. **事务**：每批最多约 2000 行、8 MiB 或 50 毫秒，放在一个 `BEGIN IMMEDIATE` 事务里：写 blob → 写 raw_chunks（仅 Claude）→ 写派生数据 → 累加会话统计 → 增加会话的 `revision` → 写 `change_log` → 更新文件检查点 → `COMMIT`。进程崩溃后从上一个检查点重新读即可。
5. **文件改写、迁移、删除**：
   - 文件变小、文件头 hash 变了、或尾部指纹对不上：说明文件被改写，删除对应会话的派生数据，从头重新导入。
   - Codex 把 `.jsonl` 改写成 `.jsonl.zst`，或挪到 `archived_sessions/`：用会话 ID 匹配到已有记录，内容前缀一致就把旧文件标为 `superseded`，检查点转移到新文件。两份同时存在时优先用 `.zst`。
   - Claude 的文件被清理：标记为 `missing`，数据保留。标记为 `missing` 的文件重新出现时，先把它改回 `active`，再按上面的规则判断（变短了就重建）；只有会话的**其他** missing 文件才会阻止重建。
   - 被改写的文件，它的 `raw_chunks` 在重建的同一事务里删掉，之后从头重新存档。
6. **规则升级**：启动时，`adapter_version` 低于当前版本的会话逐个重建，每个会话一个事务；存档层（包括 `raw_chunks`）不动。派生层的表结构有不兼容的变化时，丢弃整个派生层后从源文件和 `raw_chunks` 重新导入，存档层保持不动。M1 中只能从源文件重建：会话有任何源文件处于 `missing` 时不重建（CLI `rebuild` 和规则升级都跳过，并给出明确提示），以免删掉无法再导入的数据；从 `raw_chunks` 重建以后再做。
7. **首次导入**：本机现有约 1.42 GB 数据，预计需要几分钟，进度通过 SSE 推到界面上。

### 5.5 实时推送

写入事务提交后，worker 把本批的变化（涉及的会话、新的 revision、更新后的统计）发给主线程，主线程通过 SSE 推出去，不轮询数据库。SSE 的事件 ID 就是 `change_log` 的序号，断线重连时按 `Last-Event-ID` 补发；如果太旧、已被清理，就发一个 `resync` 让客户端重新加载。

### 5.6 保留与清理

- 会话结构和统计永久保留。
- 超过 180 天的会话，或者数据库超过大小上限（默认 2 GB）时，删掉旧会话的大块内容和全文索引，状态改为 `pruned`，然后回收没有被引用的 blob，执行 `incremental_vacuum`。天数和上限都在配置里。
- 服务启动时检查最旧的 Claude transcript，离 30 天清理期限不足 7 天就在界面顶部提醒。
- **预计体积**：现有数据导入后约 450–600 MB，之后每月增长约 80–100 MB。

### 5.7 远端（以后再做）

- PostgreSQL 实现放在 `packages/storage-postgres`，用 Kysely 的 Postgres dialect，全文检索用 `pg_trgm`，大块内容存 `bytea`（或者换成对象存储的 BlobStore 实现）。
- 写入远端前经过 `Redactor` 脱敏：常见的密钥格式（API key、`gho_` / `sk-` 前缀、JWT、`.env` 里的值）替换成 `[REDACTED:<类型>]`；连接必须启用 TLS。
- 通过配置切换：`storage: { kind: 'sqlite', path }` 或 `storage: { kind: 'postgres', url }`。

## 6. Server API

| 接口 | 用途 |
|---|---|
| `GET /api/sessions?agent=&cwd=&status=&q=` | 会话列表；带 `q` 时走全文检索 |
| `GET /api/sessions/:id/tree` | 主会话和所有子 agent |
| `GET /api/sessions/:id/turns` | 轮列表 |
| `GET /api/turns/:id` | 一轮的完整链路：步、内容块预览、工具调用、hook |
| `GET /api/sessions/:id/curve` | 上下文 token 曲线和压缩标记 |
| `GET /api/compactions/:id` | 压缩详情 |
| `GET /api/sessions/:id/context?step=<seq>` | 第 N 步发出时模型实际看到的上下文 |
| `GET /api/headers/:id`、`GET /api/headers/diff?a=&b=` | 请求快照及其差异 |
| `GET /api/blobs/:ref` | 按需加载的大块内容 |
| `GET /api/raw?file=&offset=&len=` | 原始 JSON 记录 |
| `GET /api/stream` | SSE：会话列表变化、会话内新增内容、导入进度 |
| `GET /api/status` | 服务和导入状态（worker / 线程内、扫描进度、最近一次错误） |

只监听 `127.0.0.1`，不向外发出任何请求；`Host` 头不是 `127.0.0.1:<port>` 或 `localhost:<port>` 的请求返回 403（防 DNS rebinding）。显示时隐藏 `creator_user_id`、`userEmail` 这类账号字段（键列表 `PRIVATE_KEYS` 在 `packages/model`）：
- 返回的 JSON 删掉这些键。
- 从这些字段的值里提取**原子值**：其中的邮箱地址和 UUID；整个值是单个 token（不含空白）时取整个值。Claude Code 的 `session_context.userEmail` 是一整段话，只取其中的地址。
- 导入时把学到的值随批次提交（`IngestBatch.privateValues`），存储按并集保存在 `app_state`（键 `private_values`），跨所有文件和会话（包括子 agent）有效，不经任何 API 返回。
- server 每个请求读取这组值，在所有输出里替换：所有 JSON 响应（会话、树、轮、轮详情、工具输入输出、请求快照、搜索结果）的每个字符串、`/api/raw`、`/api/blobs`（UTF-8 文本按文本替换；其他编码和二进制按 latin1 逐字节视图替换其中的 ASCII 形式；和所有 `/api/*` 响应一样是 `no-store`）。邮箱和 UUID 不区分大小写；邮箱替换成 `[redacted:email]`，邮箱的本地部分（@ 之前，≥ 6 个字符、不是 admin/info/user/test/support/contact 这类常见词）单独出现（按词边界）时也替换成 `[redacted:email]`；其他值替换成 `[redacted:account]`。
- 读取这组值失败、且本进程还没成功读到过时，`/api/*` 返回 500（"privacy filter unavailable"），不输出未脱敏的数据。
- 搜索词包含某个账号值，或是某个账号值的一部分（≥ 4 个字符）时，返回空结果，避免通过命中位置泄露。
- 解析时 Claude 适配器也会在渲染的附件文本里替换同一文件里已见到的值；无法识别的记录（含 `system/*`）先去掉账号字段、替换这些值再存成文本。

返回值即 `packages/model` 里 `api.ts` 的类型：`/api/sessions` 返回 `SessionListResponse`（`sessions`、`nextCursor`；带 `q` 时另有 `hits: SearchHit[]`），支持 `limit`、`cursor`、`roots=false`，`status` 可用逗号分隔多个值；`tree` 返回 `SessionNode[]`（传子 agent 的 ID 也返回整棵树）；`turns` 返回 `Turn[]`；`turns/:id` 返回 `TurnDetail`；`headers/:id` 返回 `RequestHeader`；`blobs/:ref` 返回原始字节（能按 UTF-8 解码时为 `text/plain`）；`raw` 返回 `{ ref, json }`，`json` 经过账号字段过滤，不返回未过滤的原文。错误统一为 `ApiError`（400 参数错误，包括无效 cursor 和非法的 URL 转义；403 Host 不对；404 不存在，`/assets/` 下不存在的文件也是 404 而不回退到 index.html；501 尚未实现）。带 `q` 时最多在 1 万个（按过滤条件的）最近会话里找命中所在的会话，找不到会话的命中不返回；M1 只搜内容块文本，搜索框的界面在 M4。M1 中 `/api/stream` 和 `/api/sessions/:id/context` 返回 501（分别在 M4、M2 实现），界面每 5 秒轮询一次。

## 7. 界面

**会话列表**：按项目（cwd）分组，用 agent 标签区分来源，显示状态（live / 已结束 / 源文件已删除 / 已清理）、模型、轮数、总 token、压缩次数。支持全文搜索和过滤。

**会话视图**（参考 deepseek-harness 的 Trajectory 视图）

```
┌──────────────────────────────────────────────────────────────────┐
│ 上下文曲线：横轴是步，纵轴是上下文 token 数，压缩处是一个陡降点   │
│ ▁▂▃▄▅▆▇█▇ ↓ ▂▃▄▅▆ ↓ ▂▃                                          │
├───────────────────────────────────────┬──────────────────────────┤
│ 记录列表                               │ 详情面板                  │
│ ━━ Turn 3  human  42s  18.2k tok ━━━━ │ 选中项的完整内容：         │
│   Step 1  opus  ttft 1.2s  4 tools    │  · 输入 / 输出             │
│     ├ Bash  ✓ 0.8s                    │  · usage、耗时             │
│     ├ Agent ▸ (子会话，可展开)         │  · 请求快照（系统提示词、   │
│     └ Read  ✓                         │    工具定义，带 diff）      │
│   ⚙ 请求变化：工具定义 +2              │  · 原始 JSON               │
│   ◆ 压缩  auto  208k → 12k  31s       │                            │
│   Step 2 ...                          │                            │
└───────────────────────────────────────┴──────────────────────────┘
```

**压缩详情**分四个标签页：
1. **触发**：自动还是手动，压缩前 token 数占上下文窗口的比例，耗时
2. **被压掉的内容**：被遮蔽的那段上下文，在记录列表中淡化显示，可以跳转
3. **摘要**：Claude Code 显示摘要原文；Codex 标注"已加密"；压缩提示词标注"未记录（v2 可补）"
4. **前后对比**：两侧并排显示压缩前后的上下文，标出原样保留的内容，以及 token 的变化

**实时模式**：会话还在运行时，新的步骤会自动追加到列表末尾，可以选择是否自动滚动。

## 8. 里程碑

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| M0 | monorepo 脚手架、模型类型、仓储接口、契约测试框架、fixture 收集和脱敏脚本 | `pnpm test` 能跑通 |
| M1 | SQLite 实现（建表迁移、BlobStore、检查点）、Claude Code 适配器、增量导入、会话列表、记录列表和详情面板 | 能完整浏览本机任意一个 Claude Code 会话，包括子 agent；契约测试通过 |
| M2 | 压缩建模、`context_items`、上下文曲线、压缩详情四个标签页、请求快照 diff | 那个 208k → 12k 的会话能完整看清压缩经过 |
| M3 | Codex 适配器（含 `.zst`、`archived_sessions`、改写和迁移识别） | 本机全部 Codex 会话导入成功，能在同一个界面里浏览，包括压缩 |
| M4 | 实时跟随、SSE、全文检索、保留与清理、Claude 清理期限提醒 | 正在运行的会话，新步骤会在 1 秒内出现 |
| v2 | 实测并接入 `OTEL_LOG_RAW_API_BODIES` 和 Codex 的模型请求 hook，补齐压缩提示词和原始输出；PostgreSQL 实现和 Redactor | `missing` 列表变短；PostgreSQL 实现通过同一套契约测试 |
