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
| Q8 | v1 只读本地文件。v2 的第一部分已接入：Claude Code 的原始请求和响应（`OTEL_LOG_RAW_API_BODIES=file:<目录>`，§4.4）。Codex 不提供请求内容（它没有等价的机制，rollout 里也没有），所以这一项只有 Claude Code |
| Q9 | 使用数据库，存储会话列表和完整的会话链路 |
| Q10 | 命令名 `agent-observer`，默认端口 3090 |
| Q11 | 测试数据取自本机真实会话，用脚本脱敏后提交进仓库 |
| Q12 | Claude Code 存原始行和完整内容；Codex 只存完整内容，查看原始记录时回源文件读 |
| Q13 | 本地数据库位于 `~/.agent-observer/observer.db` |
| Q14 | 默认只在服务运行时导入（实时模式）；也可以让服务不监视、只在要求时扫描（手动模式），或用 `agent-observer import` 一次性导入任意位置的文件（§5.4 第 8 步）。最旧的 Claude transcript 离 30 天清理期限不足 7 天时，界面顶部提醒 |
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
  seq; role; kind; text | preview + blobRef; flags;   // flags：meta、synthetic、encrypted、compact_summary、sidechain、replayed（只进上下文模型的历史：Codex fork 子线程继承的父历史、replacement_history）
}

ToolCall {
  nativeCallId; name; kind: 'builtin' | 'mcp' | 'custom' | 'shell' | 'subagent';
  input; output: preview + blobRef;
  status: 'pending' | 'ok' | 'error' | 'denied' | 'interrupted';
                                         // 没有结果就结束的调用：所在的轮以 interrupted / error 结束时（Codex 的 turn_aborted，
                                         // Claude Code 没收尾的轮被下一个提示词关掉），组装器把它改为 interrupted（结束时间取轮结束），
                                         // 之后迟到的结果照常补全；会话已结束（ended / source_missing / pruned）时仍是 pending 的
                                         // 调用（不论在哪一轮，通常是最后一轮没收尾）读取时显示为 interrupted，会话恢复后又显示 pending
  exitCode?; durationMs?; subagentSessionId?;
  extra?: preview + blobRef;             // 结构化补充（Codex：exec 的命令 / 退出码 / 耗时 / 输出，apply_patch 的文件改动和 diff），JSON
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
  raw?;                                 // 产生这一条的原始记录（kept 条目是压缩记录），截断重解析时据此删除
}

RequestHeader { hash; system: blobRef; tools: blobRef; toolNames; params; model }   // 按 hash 去重

Usage { input; output; cacheRead; cacheWrite; reasoning }   // input 是未命中缓存的输入 token；OpenAI 风格的 usage 由适配器减去 cached tokens

RawRef { fileId; line; offset; len }    // 每个实体都带，界面可以一键跳到原始 JSON
```

**上下文模型的规则**（组装器 `packages/ingest/src/context-model.ts`）：
- 发给模型的每个内容块进入当前 epoch，`addedStepSeq` 是它出现时的下一个步序号（第 N 步自己的输出要到第 N+1 次请求才在上下文里）。只有同时是 `role=system` 且 `kind=meta` 的块（系统提示、无法识别的记录）不进上下文；`isMeta` 的 user 消息和渲染进上下文的附件（包括 hook 的 `rendered` 输出）都进上下文。摘要块单独处理。
- 一次压缩把旧 epoch 里所有还在的条目标记 `droppedStepSeq` = 下一个步序号、`droppedByCompactionSeq` = 这次压缩；`shadowed` 是这些条目的 seq 范围。
- 原样保留的消息（Claude 的 `preservedMessages.uuids`，没有时沿 `parentUuid` 从 `preservedSegment.tailUuid` 走到 `headUuid`）按记录 uuid 找到内容块：找到的记为 `keptRefs` 里的 `{kind:'block'}`，并在新 epoch 里加一条 `kept` 条目（同一个块）；找不到的（hook、提示这类不带模型内容的记录）记为 `{kind:'native'}`。
- 新 epoch 的顺序：摘要、`kept` 条目、之后的内容。
- token 估计：
  - 文本、工具调用和结果按 UTF-8 字节数 / 4 估计（请求快照的系统提示词和工具定义也按字节数）。这对代码和 JSON 偏低约 1.4 倍，所以估计和上报的差额在界面上显示为"未归属"（`unattributed` = 上报 − 估计），而不是悄悄折算。
  - 图片按尺寸估计：从 base64 里的 PNG / GIF / WebP / JPEG 文件头读出宽高，按读它的模型（会话最近一次请求的模型）的视觉规则缩放后取 w × h / 750。上限来自 Anthropic 的模型迁移文档：Opus 4.7+、Sonnet 5+、Fable / Mythos 是高分辨率，长边 ≤ 2576 px、≤ 3.75 MP、每张 ≤ 4784 token；更早的模型和认不出的模型 ID 长边 ≤ 1568 px、≤ ~1.15 MP（约 1600 token 封顶），这对高分辨率模型偏低，差额显示为"未归属"。读不出尺寸时用 1600。208k 会话第 54 步的估计 / 上报比因此从 0.68 升到 0.78——这是开发者本机真实数据的实测结果；compaction-full fixture 里的 base64 被截断、读不出尺寸，走 1600 的回退，仍是 0.68。图片出现在第一次请求之前（还不知道模型）时，先按旧规则估计，下一步开始时按该步的模型重新估计。
  - 工具结果里的图片拆成单独的图片块（`role=tool`，同一个 `toolCallId`），按图片估计，不按 "[image]" 占位文本。
  - thinking 在 transcript 里只有签名，没有正文：该步的 usage 到达（或更新）时，把它的 thinking 条目估计为 max(0, output − 可见输出的估计)，平均分给该步的 thinking 块，并重新写这些条目和内容块的 `tokensEst`（两者一致；重复解析结果相同）。
  - API 在服务端做的上下文编辑（`context_management`，例如清掉旧的工具结果）不在 transcript 里，没有建模；它们只体现在"未归属"里。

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
| `assistant.requestRef` → `api-request` + `api-request-shape` | `request/header`（系统提示词、工具定义、参数）。消息链 base/keep/tail 和 `api-request-blob` 不使用：上下文按记录本身重建（§3.1） |
| `tool_use` 块 / `user.tool_result` + `toolUseResult` | `tool/call` / `tool/result`（Claude 不填 `tool/result.extra`；该字段是适配器给的结构化补充，存进 `ToolCall.extra`，见 4.2） |
| `attachment.hook_success` | `hook/run` |
| `<session>/subagents/agent-*.jsonl` + `.meta.json.toolUseId` | 子会话 + `subagent/link` |
| `system/compact_boundary` | `compaction/start`，带 trigger、preTokens、postTokens、durationMs、保留的消息 |
| 随后的 `user.isCompactSummary` | `compaction/summary`（摘要原文） |
| 压缩之后重新注入的 attachments | 压缩后上下文的一部分 |
| `compact_boundary.compactMetadata.preservedMessages.uuids` / `preservedSegment` | `keptRefs`（按记录 uuid 关联到内容块和工具结果） |
| 压缩时旧 epoch 里所有还在上下文中的条目 | `shadowed` 范围（不使用 `logicalParentUuid`） |

缺失项：`prompt`、`rawOutput`、`callUsage`。

### 4.2 Codex

| 原始记录 | 统一事件 |
|---|---|
| `session_meta` | `session/start`；`base_instructions` 和 `dynamic_tools` / `compacted.replacement_history` 里的 `additional_tools` 组成 `request/header`。只认 `payload.id` 等于文件线程 ID 的那条（fork 会把父线程的 session_meta 一起拷进来） |
| `turn_context` | 请求参数：model、effort、approval_policy、sandbox_policy、permission_profile、collaboration_mode 等进 `request/header.params`，按 sha256 去重 |
| `event_msg.task_started` / `task_complete` / `turn_aborted` | `turn/start` / `turn/end`（带 duration_ms、time_to_first_token_ms） |
| 按 `token_usage_record.response_id` 切分（旧格式用 `token_count.last_token_usage`，没有 id） | Step 边界和 usage：输出项先缓存，usage 到达时发出 Step（文件结束时还没等到 usage 的最后一步，在会话不再 live 时由 final flush 发出，§5.4 第 3 步）；`input = input_tokens − cached_input_tokens − cache_write`，`cacheRead = cached_input_tokens`（`cache_write` 在现有数据里都是 0，按"计入 input、不计入 cached"处理）。**token_usage_record 时代**（文件里出现过一条 token_usage_record）：Codex 在响应还在流式输出时就执行工具，所以工具输出、子 agent 消息（agent_message）、注入的上下文、web 搜索结果会夹在同一请求的输出项和它的 usage 之间——这些先排队，Step 发出后紧跟着发出；只有 usage 记录、轮结束、`compacted`、新的用户提示词会结束一个 Step。之后的 `token_count` 只是重复（或压缩后的估算），忽略。**token_count 时代**（旧文件、或续接的会话在第一条 token_usage_record 之前）：工具输出和输入消息也结束 Step，下一条 usage 补给它；与上一条相同的 usage 视为重复忽略。时代还没确定时，缓存里工具输出 / 输入消息的位置会记下来：第一条 usage 是 `token_count` 时（旧文件里前几个请求没有 token_count），缓存按这些位置切开，和 token_count 时代一样，前面几段是没有 usage 的 Step，这条 usage 给最后一段有输出项的。轮结束之后才到、而当时没有打开的 Step 也没有等待 usage 的 Step 的 `token_count` 被忽略。token_usage_record 先挂起一条记录：紧跟的 `compacted` 的 `compaction_response_id` 与之相同时它只属于压缩调用（作为 `callUsage`，不产生 Step、不计入会话总量），否则随缓存的输出项发出（没有输出项时是空 Step）。还没确定时代就被结束的 Step，之后到达的 token_usage_record 把 response_id 补给它 |
| `response_item.message` / `reasoning` | `step/output`（推理没有 summary 时标为 encrypted） |
| `function_call`、`custom_tool_call`、`local_shell_call`、`tool_search_call`、`web_search_call`、`image_generation_call` 及其 `*_output`；托管 web 搜索只出现在 `item_completed` WebSearch 里时也作为 `web_search` 调用（同一 id 只记一次）；`item_completed` 的 CommandExecution / FileChange（旧格式 `exec_command_end` / `patch_apply_end` 带 call_id）补充耗时、退出码、命令输出和 diff | `tool/call` / `tool/result`，补充内容进 `tool/result.extra` → `ToolCall.extra`（命令输出每条截到 64 KiB，截断时 `outputTruncated`；两处重复的输出靠 blob 去重）。item_completed 的 item id 不是 call_id，所以只在能确定归属时挂上：输入里包含该命令（FileChange：改动的文件名）的唯一一个未完成调用，否则唯一一个未完成的 exec 类调用（exec、exec_command、shell、apply_patch…）；有歧义或没有未完成调用时丢弃（例如后台 `unified_exec_startup` 的完成通知） |
| `parent_thread_id`、`forked_from_*`；`collaboration.spawn_agent` + `item_completed` SubAgentActivity | 子会话 + `subagent/link`（父、子两侧都会发；子线程的 root / depth 在存储层沿 parent 链推出，父子任一先导入都对）。fork 子线程开头拷贝的父历史（`ordinal` 小于 `subagent_history_start_ordinal`）只进上下文模型，标 `replayed`，不产生轮和步；继承历史里的 `compacted` 不产生压缩，而是替换掉它之前继承的上下文（只留 `replacement_history`），继承部分整体读完才发出。子线程的第一轮记为 `subagent`（不论 turn_attribution） |
| `compacted` | `compaction/*`：`replacement_history` 作为压缩后的上下文；用 `compaction_response_id` 关联到对应的 token_usage_record，得到压缩调用的 usage |
| `*.jsonl.zst`（`sessions/` 和 `archived_sessions/`） | 流式解压（`node:zlib` 的 `createZstdDecompress`）后按行走同一个适配器，解码缓冲只有一个读块加最长的一行（最大的样本解压后 53.8 MB）；整个进程的实测峰值另算：1.4 GB rollout 的首次全量导入约 560–650 MB RSS（导入 worker 的堆上限见 §5.4）；有已提交前缀时，先单独走一遍探测（流式读过前缀算 head hash / 尾部指纹），再走一遍解析；大小取帧头的 Frame_Content_Size，head hash 和尾部指纹在同一遍里算出；`.zst` 读完即结束，未收尾的 Step 在 `flush()` 发出。创建解析器时已不 live 的 `.jsonl`（`ParseContext.final`）也一样 |
| `event_msg.task_complete` 等镜像记录、`world_state`、`ghost_snapshot` 等 | 忽略；不认识的记录发 `unknown`（去掉账号字段） |

缺失项：`prompt`、`summary`（加密，界面显示"加密，未记录"）、`rawOutput`；没有关联到压缩调用时还缺 `callUsage`、`tokens`。压缩调用的 usage 只记在压缩上，不计入会话总量。ContextCompaction 的耗时出现在 `compacted` 之后时拿不到（`durationMs` 缺省）。账号字段（`creator_account_id`、`creator_user_id` 等）不入库，它们的值进隐私掩码集合。

### 4.3 版本适配

两个 agent 的格式都在快速变化（Codex 的样本覆盖 0.145 到 0.166）。适配器按"字段存在就用"的原则写，不按版本号分支。每个适配器有一个 `ADAPTER_VERSION`，解析规则变化时加 1，已导入的会话会自动重建（见 5.5）。每个适配器都有 fixture 测试，用脱敏后的真实样本。

### 4.4 Claude Code 原始请求和响应（v2，可选）

**机制**（在 claude 2.1.319 上实测；没有正式文档，可能随 Claude Code 版本变化，所以下面处处按“认得就拆开，不认得就原样留着”来做）：设置环境变量 `OTEL_LOG_RAW_API_BODIES=file:<目录>` 后，Claude Code 把每次成功的 API 调用不截断地写成 `<目录>/<request_body_id>.request.json` 和 `<目录>/<request_id>.response.json`，并在 `<目录>/index.jsonl` 追加一行：`timestamp, session_id, query_source, model, request_id, message_id, message_uuid, request_file, response_file`。遥测关着也生效；只认 shell 环境变量、用户级或 managed 的 settings，项目级和本地的 settings 里写了不生效。扩展思考的内容在 body 里是被抹掉的。一次“say hi”的请求约 75 KB（12 个工具），随上下文增长。

**三个决定：**
- **body 从这个目录来（Q5）。** agent-observer 从不设置这个环境变量，也不改 Claude Code 的任何配置；`doctor` 和界面的设置页给出要复制的那一行、它可以放在哪里，并注明这个机制可能随版本变化。目录由配置 `sources.claude-code.rawBodiesDir` 指定（默认 `~/.agent-observer/raw-bodies`），目录不存在时什么都不做。
- **存进 blob 库，去重、压缩，默认留 30 天（Q3）。** `retention.rawBodies.maxAgeDays` 可配，`0` 表示永久保留；到期后内容**自动**清除（不需要 `prune`，也和 `retention.auto` 无关），只留从它得到的结构化信息（§5.6）。
- **从不删除或修改这个目录里的文件（Q7）。** 清理是用户自己的事；`doctor` 和设置页显示目录的大小和文件数并说明这一点。

**和 transcript 的对应：** `message_id` = 记录的 `message.id`（即 Step 的 `nativeRequestId`，按它挂到步上，主会话和它的子 agent 都找）；`message_uuid` = 记录的 `uuid`，`request_id` = `requestId`（`request_body_id` 和 transcript 里的 `requestRef` 不是一回事）。`query_source` 记在 body 上，取值不限定；实际捕获里见过的有：

| `query_source` | 是什么 | 怎么挂 |
|---|---|---|
| `repl_main_thread` | 交互式会话的主循环 | 按 `message_id` 挂到步 |
| `sdk` | `claude -p`（非交互） | 按 `message_id` 挂到步 |
| `agent:builtin:<type>` | 子 agent 的调用（索引行的 `session_id` 是主会话的，验证时的子 agent 捕获如此） | 按 `message_id` 挂到子 agent 会话（`<主会话>/agent-…`）的步 |
| `compact` | 压缩调用 | 按时间挂到压缩（见下） |
| `generate_session_title` | 生成会话标题的内部调用 | transcript 里没有对应的步，不挂；计入“没有对应的步” |

没见过的值照存，按 `message_id` 试着挂步，挂不上的同样计数。挂不上的（会话没导入、内部调用）由 `doctor` 和设置页显示，不悄悄丢掉。

**压缩调用**的 `message_uuid` 对不上任何记录、`requestId` 也没有落盘，所以按会话 + `query_source=compact` + 时间配到压缩上（`pairCompactBodies`，各存储实现共用）：
- 调用发生在 `compact_boundary` 写出之前（实测早 66 ms），而且**一次压缩可以有不止一次 compact 调用**（实测 haiku 的一次 `/compact` 发了两次，其中一次只返回了一个字符；前一次失败后重试也是这样）。所以每个压缩拿走上一个压缩的 boundary 之后、到它自己的 boundary 为止的**全部** compact body，按时间排列。
- 只有一个这样的 body 都没有的压缩，才往 boundary 之后看：5 秒之内、且在下一个 boundary 之前的那些（两个时间戳来自不同的记录）。所以 boundary 之后 3 秒的调用不会被算给已经有自己调用的压缩，相隔几秒的两次压缩各拿各的。
- **生成摘要的是哪一次**（`pickSummaryCall`）：响应里模型的文本和 transcript 里那条摘要记录对得上最多的那一次。注意两者不是一回事：**原始摘要是模型的原文**（通常是 `<analysis>…</analysis><summary>…</summary>`），**transcript 里的摘要是 Claude Code 包装过的版本**——去掉 analysis、改写 summary 标签、前后加上自己的话（实测 4,538 对 4,607 字符，35 行里有 32 行原样出现），所以不能要求整段包含，而是按行比：响应文本里 16 字符以上的行在摘要记录里出现的总长度，最大的那一次；一个都对不上（或没有摘要记录）时取响应最长的一次；响应都读不到（已过期）时取最后一次。结论记在 body 行上（`summary_call`），不会每次重算，内容过期、会话 rebuild 之后也还在。这个选择是“这个压缩的各次调用里读得到响应的那些”的函数：哪一次调用的响应后来才到（文件晚到），就重新判断一次，所以不管索引分几次读、文件谁先到、body 和 transcript 谁先到，结果都和一次读完一样（有测试）；重新判断只在两种情况下发生：这个压缩还没有结论；或者有一次调用还没参与过比较（它的响应是后来才到的）**并且**当前选中的那一次的响应还读得到——这时两者一起比，后来的可以胜出。当前选中的那一次内容已经不在了（过期）时，结论保持不变：后到的响应没法和已经不在的响应比。调用的内容过期或被清理本身也不引起重算。比对有上限（每个响应只看前 256 KiB / 2,000 行，摘要只看前 1 MiB；超过 8 MiB 的响应不读），接近文件大小上限的响应不会拖住提交。
- 压缩详情的 `rawBody` 是生成摘要的那一次，`rawCalls` 是全部；**压缩提示词**取自生成摘要的那一次：它的最后一条 `user` 消息的文本（就是那段指令；之后别的角色的消息不算，它们在原始请求里照样看得到）。

**thread：** 这个版本的请求带 `thread` 字段。`create` 发送完整上下文（每个新进程、每次 `--resume` 都是）；`continue` 只发新增的消息，带 `previous_message_id`（同一轮里工具调用之后的请求就是这样，1–6 KB）；压缩调用没有 `thread`。所以“第 N 步模型看到了什么”的精确数字要沿着 `previous_message_id` 往回接：这次请求的消息 + 前面各请求的消息 + 它们各自的一条响应；链上有一环没捕获时标明不完整。前面的响应只算它的 content（作为 assistant 消息回到上下文里的那部分，不算响应文件的外壳和 usage；实测 273 B 对文件的 1,163 B），这一部分是**近似值**（thread 里那几条消息在 API 那边，不是文件；思考内容在记录里被抹掉了），界面上单独标出。

**容错（都有测试）：**
- 索引行不是合法 JSON、缺 `session_id` / `request_id`、会话 ID 不是 UUID → 计数并跳过；不认识的字段原样留在 `extra`。最后一行没写完（没有换行）→ 留到下次。
- **时间**：行里没有 `timestamp`（或读不出来）时用第一次读到这一行的时间，而不是 0；`timestamp` 在未来（时钟超前）时，保留期限和等待都从第一次读到的时间算起（`age_at` = 两者中较早的）。
- **文件比索引行晚到**：标为 `pending`（界面显示“等待文件写出”），等到这次调用满 10 分钟为止；之后记为 `request_missing` / `response_missing`。是等待还是放弃只取决于这次调用的时间（上一条）和当前时钟，和看了多少次无关（每个文件事件都会触发一次读取），同样的输入在同一时刻结果相同；`ingest --once` 的输出里写明这一趟有几条在等、几条放弃了。等待中的每一趟都看（很少：只有最近 10 分钟的调用），文件的样子（大小和修改时间）变了才重读。**已经放弃的**只在目录发生过变化（目录的 mtime 变了：有文件新增或删除）之后才重新看，每趟最多看 2,000 条，看完一遍记下当时目录的 mtime，之后目录不变就一条也不查——两万条放弃的 body，空闲时每趟的开销从 30–250 ms 降到约 2 ms，目录变化后是十趟各 7–43 ms（实测，见 architecture.md §7）。文件被**原地改写**时目录的 mtime 不变，扫描看不到；`agent-observer rebuild --raw-bodies`（§5.6）会把所有没有内容的 body 都看一遍。超过 64 MiB 的文件不读。
- **用户清理过目录**（索引变短或开头变了）→ 从头再读一遍，已导入的不受影响（按目录 + `request_id` upsert，已有内容不会被“文件没了”覆盖）。内容已经清除的 body（`expired`、`pruned`）在重读时**连文件都不读**（先查这批行对应的状态），提交也只存被写入的行引用到的 blob，所以重读不会把它们的内容再放进数据库，也不会留下没人引用的 blob。没有索引行的 body 文件 → 不导入，只计数。
- **只读该读的文件**：body 文件只按索引给的**纯文件名**在这个目录里打开，`request_file` 必须是 `<名字>.request.json`、`response_file` 必须是 `<名字>.response.json`，走 §6 的“打开源文件”入口（普通文件、不跟符号链接），带路径的名字一律不读。

**还原请求：** 请求是拆开存的（§5.3），要还原成发出去的样子：顶层键的顺序、`system` 是字符串还是数组、空的 `system` / `tools` / `messages`、没有 `messages` 键，都按记下的布局（`layout`）放回；`cache_control` 标记放回原来的块、原来的键位置；形状不认识的 `system` / `tools` / `messages`（不是数组）原样留在参数里。数字保留原文（超过 2^53 的整数、`1.0`、`1e3`）：解析时用 `JSON.parse` 的 source 和 `JSON.rawJSON`（`parseJsonExact`），从文件一路到 HTTP 响应都不经过浮点数；浏览器不支持 `JSON.rawJSON` 时（较旧的版本）界面上这些数字按普通方式显示，API 返回的文本不受影响。唯一的差别是 `metadata.user_id` 不在；`metadata` 里只有它时还原成 `{}` 而不是去掉这个键（请求确实发了 `metadata`）。对各种形状有属性测试（`raw-body.test.ts`）。

**隐私：** 请求体里有 `metadata.user_id`（设备 id、账号 uuid、会话 id）、system 提示词里可能有账号邮箱、以及模型看到的一切。`metadata.user_id` 里的设备 id 和账号 uuid 作为账号值学进去（和 transcript 里的账号字段一样，§6），这个字段本身不入库；其余内容和 transcript 的正文一样原样存、输出时按 §6 脱敏。交互式会话的请求里还有 `safeguards[].classifier_context`，其中带着操作系统用户名和 home 目录：它们不是账号值，和 transcript 里到处都有的路径一样，原样存、原样显示。原始请求和响应不进全文检索，**只有压缩提示词例外**：每个压缩一个搜索文档，内容是生成摘要的那次调用的提示词（脱敏后的前 16 Ki 字符），命中的类型是 `compaction_prompt`，点开跳到那个压缩的“摘要”标签页（§5.3“全文检索”）。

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
  ensureFile(file): Promise<FileCheckpoint>;  // 没有记录时创建 files 行，返回 fileId；file.imported 时挂在该 agent 的导入来源下（§5.4 第 8 步）
  listFiles(filter): Promise<FileCheckpoint[]>;  // filter.imported：只要导入的 / 只要根目录下的
  // 一批数据和检查点在同一个事务里提交；返回本批变化，供 SSE 推送。
  // batch.truncateFrom 有值时，先在同一事务里执行 truncateDerived(fileId, truncateFrom)，
  // 这样从 resume_offset 重新解析时，读者不会看到删了一半的状态
  commitBatch(batch: IngestBatch): Promise<ChangeSet>;
  // 删除某个文件 resumeOffset 之后的派生数据（重新解析最后一个未结束的轮之前调用）
  // 同一事务内按剩余的行重算受影响会话的统计（stats），避免重新提交时重复累加
  truncateDerived(fileId, fromOffset): Promise<void>;
  // 同样重置并重算会话统计。会话有任何源文件处于 missing 时抛 SourceMissingError、什么都不改，
  // 除非 opts.fromArchive：调用方随后从 readRawArchive 重新导入这些文件（它们保持 missing，见 §5.4.6）。
  // raw_chunks 保留；opts.discardRawOf 指定的文件（被改写的文件）的 raw_chunks 在同一事务里删掉
  rebuildSession(sessionId, opts?: { discardRawOf?: fileId; fromArchive?: boolean }): Promise<void>;
  // 文件从 0 到 raw_chunks 末尾的存档原文（按存档本身的范围，不看 committed_offset——重建会把它清零）；
  // 存档为空、有缺口或短于 committed_offset 时返回 null
  readRawArchive(fileId): Promise<Uint8Array | null>;
  markFileMissing(fileId): Promise<void>;
  // 导入的路径上换成了另一个会话的文件（§5.4 第 8 步）：同 markFileMissing，并把登记的 path 改成
  // 'replaced:<fileId>:<path>'，让这个路径可以重新登记
  markFileReplaced(fileId): Promise<void>;
  // 文件没变、但进程状态变了（例如 CLI 退出）时更新会话的 live / idle / ended；
  // 只给状态真正变化的会话加 revision，返回这些变化
  setSessionStatus(sessionIds, status): Promise<ChangeSet>;
  // 检查点、session_files、派生行的 raw_file_id 和原始存档（raw_chunks，仅 Claude）都转到新文件；
  // 旧文件标为 superseded
  markFileSuperseded(oldFileId, newFileId): Promise<void>;
  // 只有 Claude 来源会调用。低于该文件已存档末尾的字节跳过（重建后的重新导入不会重复存档）；
  // 紧接在一个小的最后块之后的块并入该块，直到约 512 KiB
  putRawChunk(chunk): Promise<void>;
  // 保留策略（§5.6）：按会话树删掉旧会话的大块内容、raw_chunks 和全文索引，状态改为 pruned；
  // policy.dryRun 时只读、只估计（只读连接上也能调用，doctor 用）
  prune(policy: RetentionPolicy): Promise<PruneReport>;
  // 给迁移 0007 之前就有的行补全文索引（§5.3），每次最多 maxRows 行、一个事务；done 时不再有待补的行
  backfillSearchIndex(maxRows): Promise<{ indexed: number; done: boolean }>;
}

interface QueryRepository {
  // 按最后事件时间倒序；page.cursor 用 model 的 sessionCursor() / parseSessionCursor()（"lastEventAt|id"），
  // 无法解析的 cursor 抛 InvalidArgumentError。只返回真正导入过的会话（见下文"占位会话"）
  listSessions(filter, page): Promise<SessionSummary[]>;
  // 全文检索（§5.3）：filter 为 SearchFilter（会话过滤 + sessionId（含它为根的整棵树）、kind、from、to），
  // 按时间、会话、种类、seq 倒序；page.cursor 是上一页最后一个命中的 SearchHit.cursor，无法解析时抛 InvalidArgumentError
  searchSessions(text, filter, page): Promise<SearchHit[]>;
  getSessionTree(rootSessionId): Promise<SessionNode[]>;    // 主会话 + 所有子 agent
  getTurns(sessionId): Promise<Turn[]>;
  getTurnDetail(turnId): Promise<TurnDetail>;               // 步、内容块（预览）、工具调用、hook
  // { points: 每一步的上下文 token（compactionSeqs = 紧挨在这一步之前的所有压缩）, compactions: 所有压缩,
  //   contextItemCount: 会话的上下文条目数 }；未知的会话抛 NotFoundError
  getContextCurve(sessionId): Promise<ContextCurve>;
  // 触发信息、摘要块、被遮蔽的条目、保留的条目，以及压缩前后的上下文（before = 这次压缩移出的全部条目；
  // after = 压缩后第一次请求看到的条目，还没有请求时是到目前为止的新 epoch。紧接着又一次压缩、
  // 中间没有请求时 after 为空，reportedTokens 为 null——那次请求属于后一个 epoch；界面显示"没有请求看到这个 epoch"）
  getCompaction(compactionId): Promise<CompactionDetail>;
  // 第 N 步发出时的上下文（该步 epoch 里 added ≤ N 且还没移出的条目），返回 ContextSnapshot：
  // sessionId、stepSeq、epoch、requestHeaderHash?、items（按 seq）、blocks（条目的内容块预览）、
  // headerTokensEst（系统提示词 + 工具的估计）、tokensEst（header + 条目估计之和）、
  // reportedTokens（API 上报的该步上下文 token；合成的出错步没有，为 null）。未知的步抛 NotFoundError
  getContextAt(sessionId, stepSeq): Promise<ContextSnapshot>;
  getRequestHeader(id): Promise<RequestHeader>;
  diffRequestHeaders(a, b): Promise<HeaderDiff>;           // 工具增删、定义变化（toolsChanged）、系统提示词、参数
  getRaw(ref: RawRef): Promise<string | null>;               // 源文件或 raw_chunks；都没有时返回 null
  changesSince(changeSeq): Promise<Change[] | 'resync'>;    // 每次最多 5000 条
  lastChangeSeq(): Promise<number>;                         // change_log 最后的序号（SSE 的起点）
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
- `search_docs` 由存储实现在写入行的同一个事务里维护（截断、重建、删除会话时一并删掉对应的文档），业务代码不碰它；契约测试的幂等矩阵也比对搜索结果。

### 5.2 SQLite 实现（v1）

- **驱动**：Node 内置的 `node:sqlite`。本机 Node 24.22.1，不需要原生编译；内置 SQLite 3.53.4 支持 FTS5、trigram 分词、JSON 函数、STRICT 表和 WAL。Kysely 通过一个轻量的 dialect 适配它。备选驱动是 better-sqlite3。
- **文件**：`~/.agent-observer/observer.db`，以 `0600` 权限创建。
- **PRAGMA**：
  - 只在建库时设一次：`page_size=8192`、`auto_vacuum=INCREMENTAL`
  - 每次打开时设：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`、`temp_store=MEMORY`
  - 用 `application_id` 识别这是 agent-observer 的数据库；检查 schema 版本放在 `BEGIN IMMEDIATE` 事务里做
- **连接**：导入跑在一个 `worker_thread` 里，用唯一的写连接；HTTP 和 SSE 用一个只读连接。WAL 模式下读写互不阻塞。同一个数据库同时只允许一个写进程（`live` 模式的 `serve`、`manual` 模式下正在扫描或导入的 `serve`、`ingest --once`、`import`、`rebuild`），由数据库旁边的锁文件保证，见 architecture.md §4。
- **迁移**：`migrations/` 里每个迁移是一个 Kysely `Migration` 对象；`migrateToLatest()` 先做只读的快速检查（已是最新就直接返回），否则在一个 `BEGIN IMMEDIATE` 事务里重新检查版本、依次执行待办迁移、写 `schema_migrations`。比本程序新的版本或别的程序的数据库直接拒绝，不做任何修改。

### 5.3 表结构

分两层：**存档层**在重建时不会动；**派生层**可以从存档层或源文件重建。完整 DDL 见 `docs/schema.sql`。

| 层 | 表 | 内容 |
|---|---|---|
| 元数据 | `schema_migrations`、`app_state` | 迁移记录；`store_id`（建库时写一次的随机 ID，重置派生层也不变）、`derived_schema_version`（派生层版本）、change_log 截断位置、学到的账号值、补索引和重新脱敏的进度 |
| 存档 | `sources` | 两个来源（claude / codex）及各自的存档策略 |
| 存档 | `files` | 每个源文件的导入进度：`committed_offset`、`resume_offset`、文件头 hash 和尾部指纹（用来发现改写）、`adapter_version`、状态（active / missing / superseded） |
| 存档 | `blobs` | 按 sha256 去重的大块内容，zstd 压缩（能省 10% 以上才压缩） |
| 存档 | `raw_chunks` | 原始行压缩后分块存储，每块约 512 KiB。只有 Claude 来源写入 |
| 派生 | `sessions` | 会话列表，统计在导入时累加好；`root_session_id` 让整棵子 agent 树一次查出 |
| 派生 | `session_files`、`session_links` | 会话由哪些文件组成；会话之间的关系（子 agent、spawn、resume、fork） |
| 派生 | `turns`、`steps`、`content_blocks`、`tool_calls`、`hook_runs` | 具体的会话链路 |
| 派生 | `request_headers` | 去重后的系统提示词和工具定义快照 |
| 派生 | `compactions`、`context_items` | 压缩事件；上下文窗口模型（条目带产生它的原始记录位置，截断时删掉尾部产生的条目、把被删压缩移出的条目恢复为在上下文中） |
| 派生 | `search_docs` | FTS5 全文索引（trigram，支持中文和代码片段），见下文"全文检索" |
| 派生 | `change_log` | 变化流水，用于 SSE 断线重连后补发，只保留最近约 1 万条 |

**大块内容**：不超过 2 KiB 的文本直接存在行里；更大的存进 `blobs`，行里只留 512 字符的预览。列表和树查询不会碰 `blobs`，详情面板点开时才去取。

**全文检索**：`search_docs` 是 contentless 的 FTS5 表（`contentless_delete=1`，不存正文；`detail=none`，不存位置——体积约为带位置时的四分之一），rowid 为 `content_blocks.id`、`tool_calls.id + 2^40`，或者 `raw_bodies.id + 2^41`（压缩提示词，§4.4：每个压缩一个文档，是生成摘要的那次调用的；只在这条 body 挂在压缩上时有，链接清掉时——rebuild、清理会话——文档一起删，重新挂上时再写；内容过期后提示词还在，文档也还在）；`search_bodies` 每个文档一行：正文的 48 位 hash，以及在正文不能从行本身得到时（blob 里取的开头、被截断的输入、替换了账号值的文本）存的正文。其余文档的正文就是行的内联列（内容块的 `text`；工具调用的名称、输入摘要、输入 JSON、输出预览，用换行连起来），查询时用 SQL 拼出来。所有查询路径都读这同一份正文。
- 收录：除 `tool_use`、`tool_result`、`image` 之外的内容块（提示词、回复、推理摘要、附件等），带 replayed / encrypted 标记的和 `developer` 角色的（Codex 每轮注入的权限、沙箱、指令文本）不收；正文取完整文本，每个文档最多 16 Ki 个字符（blob 只取开头这么多）。工具调用收名称、输入摘要、输入 JSON（最多 2 KiB）和输出预览，只在结果（或结束状态）已知后写入，所以每个调用通常只写一次；会话还在进行时 `pending` 的调用没有文档，会话结束（`ended` / `source_missing`）时还是 `pending` 的调用也写入文档，以免永远搜不到。
- **建索引时脱敏**：文档正文和 FTS 词元都来自脱敏后的文本。写文档时用整组账号值（store 学到的、本批新学到的、server 的 `privacy.extraValues` 和账号来源）对正文做 `redactValues`（工具调用的名称、输入摘要、输入、输出预览各自替换，所以在各自上限处被切开的值也能识别），所以索引里没有账号值，`[redacted:email]`、`redacted` 这些占位符可以搜到。server 的值通过 worker 消息通道（`private-values`，worker 启动 / 重启后先于 `start` 发送，值变化时再发）交给写入方，只在 worker 内存里，从不写入数据库或日志；`ingest --once` / `rebuild` 在进程里自己读账号来源。
- **重新脱敏**：`app_state.search_mask` 记下索引所用那组值的 SHA-256（只有整组的 hash，不存任何值）。这组值变了（导入学到新值、server 传来新值）时，补索引的后台分片接着做重新脱敏：对每个值（以及邮箱本地部分、值的前 8 个和后 8 个字符，用来找被截断切开的值）在索引里按 rowid 顺序查候选，正文在整组值下会变的文档重写，每片最多 500 个候选、一个事务，片间让出写队列；全部查完记下新的 hash，之后不再有开销。`serve` 里由 worker 的维护任务做；`ingest --once` 和 `rebuild` 不启动维护任务，所以在退出前把补索引和重新脱敏一次做完（每片一个事务，和后台做法相同）。进度（每个探针的 rowid 游标）只在内存里，崩溃后从头再查一遍（幂等：已经重写的文档不再含这些 trigram）。值从配置里删掉时，已脱敏的文档保持脱敏（只多不少）。真实数据副本上的开销见 architecture.md §7。
- 写入：每批的文档按 100 行一条 INSERT 批量写；hash 没变的文档（从 `resume_offset` 重新解析时再次 upsert 的行）不重写。删除只留下 tombstone（`deletemerge = 0`，删除本身不触发段重写），段在插入时照常合并；清理之后执行一次 `optimize`。
- 查询：≥ 3 个字符的词拆成 trigram，用 FTS5 MATCH 查它们的 AND（每个词最多取 24 个）；索引没有位置，所以每个候选都在正文上按所有词（不区分大小写的子串；希腊字母词尾的 ς 和 σ 视为相同，和索引的大小写折叠一致）再核对一遍：在被收录的文本里，结果和带位置的索引一致。不收录的文本（`developer` 块、带 replayed / encrypted 标记的块、进行中会话里的 `pending` 调用）搜不到。短于 3 个字符的词（中文两字词等）同样在正文上核对；全部是短词时对 `search_bodies` 的正文做 LIKE——和索引是同一份文本（包括 blob 里超出预览的部分），所以两字词和 ≥ 3 字的词命中一致（例如某个三字词的命中都包含在它前两个字的命中里）。已知限制：SQLite 的 LIKE 只对 ASCII 不区分大小写，两字的非 ASCII 词（如西里尔字母）大小写不同时不会命中。片段也从同一份正文截取，不再读 blob。已 `pruned` 的会话两条路径都跳过。`"…"` 表示短语，最多 16 个词。片段（snippet）按命中位置从行的正文重新截取，和其他输出一样脱敏（查询时脱敏是第二层）。
- 迁移 0007 在 `app_state`（键 `search_backfill`）记下需要补索引的 id 上限（0009 重建索引表时重新记下）；ingest worker 启动后分片（每片 500 行、一个事务，片间让出写队列）补齐，已 `pruned` 的会话跳过，补完删掉这个键；某一片失败时按 1 秒起翻倍、最多 5 分钟的间隔重试。补齐之前，老数据搜不到，`/api/status` 的 `ingest.searchBackfill` 显示进度。

**存档策略**：
- **Claude Code**：存原始行（`raw_chunks`）和解析后的完整内容。源文件被删后，会话状态改为 `source_missing`，数据全部保留，原始 JSON 从 `raw_chunks` 读。
- **Claude Code 原始请求（§4.4）**：`raw_bodies` 每次调用一行（按目录 + `request_id` 唯一），请求不整个存，而是拆开：每个 system block、每个工具定义、每条消息各是一个按内容寻址的 blob（`raw_body_parts`，顺序保留），其余参数（model、max_tokens、betas、thinking、thread…）存成一段 JSON（`params`）；响应整个是一个 blob。理由：整份请求彼此几乎不去重（每份都是完整上下文，一个字节不同 hash 就不同），而拆开以后 system、工具定义和已有的消息在各次请求之间是同一批 blob。`cache_control` 标记要从各块里拿出来单独记（`cache_marks`：第几块、块内路径、值、在键里的位置；只认块本身和它的 `content` 列表里的块，工具输入或 schema 里叫这个名字的键是内容，不动）：Claude Code 每次请求都把标记挪到最新的一块上，留在块里的话同一条消息在相邻两次请求里就不是同一个 blob。另外记下请求的布局（`layout`：顶层键的顺序、哪些键是拆开的、`system` 是不是一个字符串），还原整份请求时照着放回去（§4.4“还原请求”）。
  - 实测（为 fixture 捕获的那个会话：3 轮、一次工具调用、`/compact`，共 6 次调用，请求文件合计 327 KB、连响应 343 KB）：

    | 调用 | thread | 请求文件 | 整份 zstd | 拆开后新增（zstd） |
    |---|---|---|---|---|
    | 第 1 轮第 1 步 | create | 75,254 | 30,847 | 35,116 |
    | 第 1 轮第 2 步 | continue | 1,734 | 987 | 452 |
    | 第 2 轮第 1 步（`--resume`） | create | 77,326 | 31,329 | 1,197 |
    | 第 2 轮第 2 步 | continue | 6,024 | 2,724 | 2,172 |
    | 压缩调用 | – | 88,338 | 33,640 | 3,030 |
    | 压缩后第 1 步 | create | 78,593 | 32,691 | 22,769 |
    | 合计 | | 327,269 | 132,218 | 64,736 |

    整份压缩存是 132 KB，拆开是 65 KB（约一半）；不把 `cache_control` 拿出来的话是 90 KB，因为第 2 轮会把那条 34 KB 的首条消息再存一遍。首次请求拆开反而略大（小块各自压缩，吃不到块之间的重复），之后的 `create` 几乎只新增自己的消息；压缩后的那一步新增 23 KB：请求里那条约 34 KB 的 `system` 角色消息在压缩后内容不同（不是标记的差别），整条要再存一份。再往下按消息里的 content block 拆也量过，合计 64.2 KB，没有收益，所以只拆到消息。入库后实际占用：6 次调用 76.4 KB（含响应和压缩提示词），数据库文件 +131 KB（含行、索引和压缩提示词的搜索文档；没有 body 时这个会话的库是 1,081 KB）；`ingest --once` 约 0.20 s 对 0.19 s，差别在测量误差之内。`continue` 请求本来就只有增量，所以交互式的长会话里收益主要来自跨轮、跨会话共享的 system 和工具定义。
  - 这几张表属于**存档层**（和 `blobs`、`raw_chunks` 一样）：派生层重置、会话 rebuild 都保留它们，只清掉挂到步 / 压缩上的链接（`link_session_id`、`step_seq`、`compaction_seq`），会话重新导入时在同一个事务里重新挂上（哪一次是生成摘要的调用不用重算）。所以目录被用户清理之后，已导入的 body 仍然在、重置之后也还能看。行的状态：`ok`、`pending`（等文件）、`request_missing` / `response_missing`（文件没来）、`expired`（超过保留期限，内容已清除）、`pruned`（随会话一起清理）；后两种是终态，重读索引不会把内容带回来，也不会读它们的文件（`expired` 只能由 `rebuild --raw-bodies` 找回，§5.6）。
- **Codex**：只存解析后的完整内容（blob），不写 `raw_chunks`，查看原始 JSON 时回源文件读（`.zst` 流式解压到所需偏移；能读哪些范围见 §6「原始记录」）。源文件不在时显示「原始记录不可用：源文件已删除…」；文件在、但上次导入之后变了时显示「源文件在上次导入之后有变化，下一次扫描后可以查看原始记录」。

### 5.4 增量导入

1. **发现**：用 `fs.watch` 监听两个根目录，同时每 2–5 秒轮询一次 stat 兜底（macOS 的文件事件可能被合并或漏掉）。对比每个文件的 `(dev, ino, size, mtime, ctime)` 和 `files` 表中的记录；都相同就直接跳过，不读文件、不算 hash（ctime 让只改了权限的文件也会被重试，例如修好了权限的出错文件）。导入出错的文件在每次进程启动后重试一次，之后只在 stat 变化后才重试。`.meta.json` 按 stat 缓存，不变就不重读。新增的内容里没有完整的一行（只追加了半行，或只改了 mtime）时只记下新的 stat，不重新解析。 源文件只按普通文件打开：路径本身是符号链接的 transcript 不跟过去、按不存在处理（§6「打开源文件」）。
2. **读取**：从 `resume_offset` 读到文件末尾，每次读 1–4 MiB，只处理到最后一个换行符为止，没写完的半行留到下次再读。缓冲区按需扩容，以容纳最长 6.4 MB 的单行。`.zst` 文件不会被追加：stat 不变就不再解压；变了就流式重新判断：有已提交前缀时先流式读过前缀算 head hash / 尾部指纹（读到前缀后的第一个换行为止），再流式解析（RawRef 的偏移指解压后的位置）。
3. **从安全点重新解析**：一个 Step 会跨多行记录，一轮要等后面的记录出现才知道是否结束。所以检查点存两个偏移：`committed_offset` 是已读到的位置，`resume_offset` 是最早一个还没结束的轮的起点。导入进程内缓存每个文件的解析器状态：上次 `flush()` 没有产出事件（Claude Code 总是如此；Codex 见下）时，缓存停在 `committed_offset`，追加的内容直接从那里接着解析，不删数据、不重放。没有缓存（冷启动、重启）或 `flush()` 产出过事件时，先删掉 `resume_offset` 之后的派生数据，再从那里重新解析写入。因为 ID 是确定性的，重复解析结果不变。CRLF 行尾也支持：每条记录带下一行的偏移（`nextOffset`），`resume_offset` 不会差一个字节。
   - **扣着不发的内容，和会话结束时的收尾（final flush）**：Codex 的解析器在文件还可能增长时会扣住一些输出——最后一步在它的 usage 记录到来之前（§4.2），以及 fork 出来的子线程继承的历史在它完整之前——`Adapter.holdsBack` 标明这一点。文件读到头时调用 `flush(final)`：`final` 表示“这个文件不会再长了”，这时把扣住的都发出来，结果和文件一次读完完全一样。**`final` 在每次 flush 时按会话当时的状态判断（不是 live 就是 final），不是在创建解析器时定死**——会话可以在解析器建好之后、一个字节都没再写的情况下结束（超过 5 分钟没有修改、进程退出）。`.zst` 总是 final。
   - **怎么记住“上次 flush 不是 final”**：`holdsBack` 的适配器在会话还 live 时读完文件，检查点里不记 mtime（`files.mtime_ms` 留空；中途被打断、没写到最后一批的读取也是这样）。这样的文件不会被“stat 没变就跳过”：每次扫描比一下 head hash 和尾部指纹（只有 live 的会话才有这种文件，一般是个位数）；会话还 live 就不解析、不写行，只在文件的身份变了时（同样的内容换了一个 inode，例如被重命名替换；或多了半行）让检查点跟上 dev / inode / size，这样它的原始记录仍然读得到（mtime 仍然不记）；**一旦不是 live 了——哪怕文件一个字节都没变——就做一次 final flush**：**进程里有缓存的解析器**（停在已提交的末尾、从没按 final flush 过）时，库里正好是它发出过的行：直接 flush，只写 flush 新产生的行。**没有缓存**（重启之后、手动模式下新的一次扫描、文件消失后又回来）时，检查点上的“不是 final”只是一个提示，并不证明库里缺什么：把已提交的部分空读一遍再 flush（不写库），得到“一次读完”应有的行数（轮、步、内容块、工具调用、压缩；每读一块就计数并丢弃这些行，不留在内存里，见 architecture.md §7），和库里这个会话已有的行数比——一样就什么都不写；不一样才从 `resume_offset` 截断重写（和没有缓存时的追加一样）。只比行数是因为：final flush 只要发出东西，就一定带来新的行（一个步——包括只有 usage 的空步——或继承历史的内容块），不会只是更新已有的行；适配器层有测试钉住这一点（fixture 两个 rollout 的每一个前缀，加上各种扣住输出的形状）。所以收尾永远不会把同一批输出写两遍，会话行上的计数（步数、工具调用数等）始终等于行数（测试对每种情况和幂等矩阵都检查这个不变量）。然后记下 stat，之后照常跳过。flush 什么都没产生时（文件正好停在一轮结束处）只记 stat，不写任何行、不加 revision、不发变更事件；会话状态由随后的状态同步去改，和别的没变化的文件一样。**已被清理（pruned）的会话不做收尾**：只记下 stat，一行都不写——只有新的字节或 rebuild 才能让会话离开 `pruned`（§5.6），收尾不算新的字节。这一批和普通的批次一样写变更日志，所以打开着的页面不用刷新就能看到补上的那一步。适用于：长时间运行的 server 里会话超时、超时之后才启动的 server、手动模式下超时之后的一次扫描（手动模式没有轮询：超时之后、下一次扫描之前，会话仍显示 `live`，状态和收尾都在那次扫描里完成）、`.jsonl` 之后变成 `.zst`（新文件接手检查点时没有 stat，同样会 flush）。会话在收尾之后又继续写（resume）：收尾发出过事件，所以缓存作废，下一次追加从 `resume_offset` 截断重放，结果仍和一次读完相同（幂等矩阵里有这种情况，含分块追加和 CRLF）。文件在会话还 live 时消失：同一个进程里缓存的解析器先把扣住的写出来，再把文件标为 missing——不管是文件监视事件先到（按路径处理的那条路）还是下一次扫描先发现；同时检查点记成“已经收尾”（mtime 记为 0：收尾做过了，文件最后的 stat 不知道），缓存作废。文件之后回到原处：内容没变就只记下 stat，不再 flush；变长了就从 `resume_offset` 重放，结果和一次读完相同（同一进程和中途重启都有测试）。重启之后才发现文件没了则做不到收尾（Codex 不留原始存档，字节已经没了）。
   - Claude Code 的解析器什么都不扣（每条记录到了就发：同一个 `message.id` 分几条记录到达的 assistant 消息、没有结果的工具调用、开着的轮、进行到一半的压缩，都是当时就写、后面的记录再补），所以没有这个问题；有测试在这些位置截断文件，验证“live 时读入、之后没有新字节就结束”和重新导入一次的结果相同，而且结束时不需要重读文件。
   - **已有数据的修复**：这条规则之前的版本只在创建解析器时判断一次，live 时读过、之后没再变的会话，扣住的内容一直没写（实测真实数据里主要是没有自己的轮的子线程缺继承的历史；以未答复的工具调用结尾的会话缺最后一步）。升级后第一次有写入动作时（扫描、`import`、rebuild 之前）做一次性的修复（`reopenUnfinalized`，在 `app_state.final_flush_repair` 留记号，每个库只做一次；新库、空库上只留记号，所以这个版本自己写的文件——包括刚 `import` 进来的——不会被当成旧版本留下的再读一遍）：把停在一轮中间（`resume_offset < committed_offset`）的 Codex 文件的检查点标成“上次 flush 不是 final”（包括 `.zst`：它可能是从 live 时读过的 `.jsonl` 接手的检查点；**不包括会话都已 pruned 的文件**），这次扫描就把它们各重读一遍。这些文件当初是不是已经按 final 写过，检查点上看不出来，走的就是上面“没有缓存”的那条路：空读加 flush 算出一次读完应有的行数，和库里已有的比，一样就只记 stat，不写、不加 revision、不发事件；不一样才从 `resume_offset` 截断重写。这一次扫描（以及修复被打断之后、下一个进程的第一次扫描）在日志里说明重读了几个文件、其中几个真的补写了内容；每次扫描的报告里也有这个数（`reopened`）。不需要升级适配器版本（完整文件的解析结果没有变），也不需要手动 rebuild。`ingest --once` 的那一行输出里同样写明重读了几个文件（没有就不提）。这次修复只动 `files` 的检查点和 `app_state` 的一个记号，和原始请求的表（§4.4）无关；同一次扫描里先做收尾，原始请求目录的读取和到期清除照常排在最后（第 9 步）。代价（本机真实数据，471 个 Codex 文件，其中 52 个停在一轮中间）：这 52 个文件各被重读一次。它们确实缺行时（旧版本在 live 时读入留下的状态）这一次扫描 6.7 秒，52 个会话被补写，之后全部 457 个会话和重新导入一次逐行相同；行本来就齐全时（文件当初是结束后才读的）什么都不写、revision 和变更日志都不变，花的只是把这 52 个文件空读一遍的时间：本机这份副本上 0.6 秒，审查时在同样形状的库上测到约 5 秒（52 个 `.zst` 各解压重放一遍；取决于这些文件有多大）。平时空扫约 0.2 秒。
4. **事务**：每批最多约 2000 行、8 MiB 或 50 毫秒，放在一个 `BEGIN IMMEDIATE` 事务里：写 blob → 写 raw_chunks（仅 Claude）→ 写派生数据 → 累加会话统计 → 增加会话的 `revision` → 写 `change_log` → 更新文件检查点 → `COMMIT`。进程崩溃后从上一个检查点重新读即可。
5. **文件改写、迁移、删除**：
   - 文件变小、文件头 hash 变了、或尾部指纹对不上：说明文件被改写，删除对应会话的派生数据，从头重新导入。
   - Codex 把 `.jsonl` 改写成 `.jsonl.zst`，或挪到 `archived_sessions/`：按文件名里的线程 ID 归组，每个线程只导入一份——解压后最长的那份，一样长时优先 `.zst`、再优先 `archived_sessions/`；其余副本只计数（doctor 的"duplicate"），不登记。例外：修改时间在 5 分钟内（live）且比最长副本更新的 `.jsonl` 排第一——它是正在写的会话，前缀检查再决定追加还是重建；但它比最长副本短、而且字节正好是最长副本的前缀时，最长副本已经包含它的全部内容，仍以最长副本为主（否则界面会在它 live 的 5 分钟里少掉后面的 Step）。只有不是前缀（分叉了）或更长时，live 的 `.jsonl` 才排第一。同一次扫描里已按某个 stat 解码校验过的 `.zst` 不再重复解码。要被读的 `.zst`（新文件或 stat 变了）在还有别的副本时先完整解码一遍校验（解码失败、截断、长度和帧头不符都算坏），坏的标为 `error`（`last_error` 以 "not used:" 开头）并改用下一个副本，所以损坏或写了一半的 `.zst` 不会顶替健康的 `.jsonl`；stat 不变的坏文件之后直接跳过，不再解码。检查点转移前同样先校验新主副本。主副本换了文件时，把该线程已导入的旧文件（还在或已删除/挪走）标为 `superseded`，检查点转移到新文件，再按普通规则判断：内容前缀一致就当追加（例如恢复的会话写出比旧 `.zst` 更长的 `.jsonl`），不一致就重建。旧文件消失不会让会话变成 `source_missing`。例外：已导入的那份副本消失了，剩下的副本（解压后）比已提交的位置短（例如 `archived_sessions/` 里更早的、只到中途的副本）时，不转移检查点、不从短副本重建：派生数据原样保留，消失的文件按普通规则标为 `missing`，会话读作 `source_missing`，短副本不登记（每次扫描都这样判断：`.jsonl` 看 stat 大小，`.zst` 读帧头里的解压后长度；帧头没写长度的 `.zst` 解码一次，长度按（路径、大小、mtime）在 coordinator 的生命周期里缓存，不变就不再解码）；之后同样长或更长的副本（例如原文件）回来时照常接管。已知限制：工具确实把文件改写得更短（不是旧副本）时，也会这样保留旧的行；目前的出路是 `agent-observer rebuild --reset-derived`，它会丢掉这个会话（下次导入时按改写后的文件重新建立）。
   - Codex 的 live 判断：`.jsonl` 在 5 分钟内修改过算 live，`.zst` 一律算已结束。会话从 live 变成 ended 时（没有新字节），除了更新状态，还要把解析器扣住的内容写出来（第 3 步的 final flush）。
   - 文件错误的清除：`/api/status` 的 `lastError` 只在这个文件干净地导入、或以"未变"跳过且它的状态不是 `error`（确实可读）之后才清除；坏的 `.zst` 是唯一副本时，每次扫描都以"未变"跳过，错误一直保留。
   - 同一会话里重复出现的 `response_id`（之后的轮里又出现）：写入时第二个起加 `#2`、`#3`……（按 `seq` 顺序，重新解析结果不变），不会撞唯一索引让整个文件进入 `error`。
   - 导入 worker 的内存上限：`resourceLimits` 为 `{ maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 }`；1.4 GB rollout 的首次全量导入整个进程的实测峰值约 560–650 MB RSS。worker 内存不足（`ERR_WORKER_OUT_OF_MEMORY`），或连续两次在同一个当前文件（进度里的 `current`）上崩溃时，这个文件按当时的 stat 隔离：下一个 worker 把它标为 `error`（`last_error` 为 "too large / crashed the ingest worker"），stat 变之前都跳过，进程重启后也不再重试——而不是无限地重启、再崩溃。扫描循环结束后（标记消失的文件、存档重建、同步状态之前）进度里的 `current` 先清空，所以这些阶段崩溃时不隔离任何文件。解除隔离：文件变化，或停掉 server 后运行 `agent-observer rebuild <session>`（主线程、不受 worker 内存上限）。
   - Claude 的文件被清理：标记为 `missing`，数据保留。标记为 `missing` 的文件重新出现时，先把它改回 `active`，再按上面的规则判断（变短了就重建）；只有会话的**其他** missing 文件才会阻止重建。
   - 被改写的文件，它的 `raw_chunks` 在重建的同一事务里删掉，之后从头重新存档。
6. **规则升级**：启动时，`adapter_version` 低于当前版本的会话逐个重建，源文件重建每个会话一个事务；存档重建按下文的崩溃恢复设计；存档层（包括 `raw_chunks`）不动。派生层的表结构有不兼容的变化时（迁移提高 `DERIVED_SCHEMA_VERSION`），丢弃整个派生层后从源文件和 `raw_chunks` 重新导入，存档层保持不动：
   - 写入方 `migrate()` 发现 `app_state.derived_schema_version` 低于当前版本时，先算重置会丢掉哪些会话（`derivedResetLoss()`：有非 superseded 的文件源已不在——状态为 `missing` 或路径已不存在——且没有完整原始存档的会话；Codex 不写存档，所以源文件已删除的 Codex 会话都算）。有这样的会话时**拒绝自动重置**，什么都不改，抛 `DerivedResetBlockedError`（带会话列表）：`serve` 和 `ingest --once` 不启动并给出提示（不兼容的派生层没法只读地继续用，所以不做只读模式）；`doctor` 的 `derived layer` 一项显示会丢掉的会话数；`agent-observer rebuild --reset-derived` 先打印会丢掉多少个会话（列出前 10 个 ID），再强制重置（`migrate({ resetDerived: 'force' })`）并重新导入；丢掉的会话如果因为还在的子 agent 留下一行（没有步骤的占位行），这一行是 `source_missing`（不删：子会话的父链接要用它），界面显示源文件已删除的说明，而不是一个空的已结束会话。占位行（被引用、但自己的文件还没导入过的会话）在创建它的那一批里就写成 `source_missing`，它自己的文件第一批导入时整行被替换；所以重置提交后、重新导入前进程被杀（`kill -9`）也不会留下读作 `ended` 的占位行——没有"重置之后再改状态"这一步可被跳过。旧版本写成 `ended` 的占位行（`adapter_version` 0、没有文件关联）由迁移 12 改为 `source_missing`。判断有没有完整存档只看 `raw_chunks` 的起止偏移，不解压。没有会丢的会话时自动重置：在**一个事务**里（外键检查在事务外临时关掉，整表删除走 SQLite 的快速路径）清空所有派生表（会话、轮、步、内容块、工具调用、hook、请求快照、压缩、上下文条目、全文索引、`search_bodies`、`change_log`）和描述它们的 `app_state` 键（补索引、optimize、`search_mask`），把所有非 superseded 文件的检查点清零（大小、指纹、偏移、`adapter_version` 0；`missing` 保持 `missing`，其余改回 `active`），再写入新版本。崩溃时要么还是旧数据和旧版本（下次启动再重置），要么是空的派生层和新版本。461 MB 的真实数据副本上这一步约 1.3 s。
   - 之后的重新导入不阻塞：就是 worker 的普通扫描（源文件还在的从头导入）和启动时的存档重建（`missing` 且版本落后的 Claude 文件从 `raw_chunks` 重放），都按检查点逐批提交、崩溃后接着做。界面期间显示正在导入的进度。
   - 保留：`sources`、`files`（身份）、`blobs`、`raw_chunks`、学到的账号值、`store_id`。源文件已删除的 Codex 会话没有原始存档，重置后不再存在（只有 `--reset-derived` 会这样做，见下）。
   - SSE：`change_log` 的自增序号跳过一个，并把截断位置记到跳过的那个序号，所以重置前拿到的任何游标重连时都会 `resync`。
   - 只读连接（HTTP server）看到旧版本时拒绝打开并提示先运行导入进程；版本比程序新时（`SchemaMismatchError`）写入方和只读方都拒绝。
   - 全量 `agent-observer rebuild` 也可以走这条路径，条件是什么都不会丢：先扫描一遍（让 `missing` 是最新的），然后每个非 superseded 的文件都属于启用的来源、在配置的根目录下，并且 `derivedResetLoss()` 为空（源已不在的都是存档完整的 Claude 文件）。否则逐个会话重建：源文件已删除又没有完整存档的会话跳过并保留，被停用的来源和不在配置里的根目录下的会话不动。`rebuild --reset-derived` 不看这些条件，按上一条先报告再重置。
   - 源文件还在：从源文件重建。
   - 源文件已删除（Claude 会在 30 天后清理 transcript）：`raw_chunks` 从 0 连续覆盖到 `committed_offset` 时，从存档原文重新解析（`readRawArchive` + `rebuildSession(…, { fromArchive: true })`）；启动时（进程的第一次扫描）对 `missing` 且版本落后的文件自动这样做，rebuild 时也一样；失败的（会话, 适配器版本）在进程内记住，不再重试。文件保持 `missing`；会话从重放的第一批起就是 `source_missing`，会话摘要的 `adapterVersion` 取它所有文件（不含 superseded 文件）的最小值，所以重放没走完（崩溃或抛错）时会话读作版本落后。删除行（`rebuildSession`）和重放不在同一个事务里，所以按崩溃恢复设计：`rebuildSession` 把文件的 `adapter_version` 清零，重放的每一批也写 0，只有最后一批写当前版本——中途崩溃后文件仍是"`missing` 且版本落后"，下次启动从存档完整重放一遍（`readRawArchive` 按存档本身的范围读，不受已清零的 `committed_offset` 影响）。存档替代不了时抛 `SourceMissingError`，`reason` 说明原因（`archive_gap`：某个缺失文件的存档为空、有缺口或短于已提交位置，消息里写明并列出文件；`no_archive`：没有可重放的存档）。`ingest --once` 的 `rebuilt` 计数包括这些存档重建，失败的进 `errors`；`doctor` 列出版本落后、下次启动会从存档重建的文件数，以及无法重建的会话和原因。结果和源文件还在时的重建相同（子 agent 的 `.meta.json` 也不在时除外）。
   - 存档有缺口：仍然不重建（CLI `rebuild` 和规则升级都跳过，并给出明确提示），以免删掉无法再导入的数据。
   - 界面横幅（会话页，任一条件成立时显示）：
     - 会话的 `adapterVersion`（所有文件的最小值，不含 superseded 文件）低于当前版本（`/api/status` 的 `adapterVersions`）：有文件由旧版解析器导入，或存档重放没走完；
     - 会话有步骤但没有上下文条目（`ContextCurve.contextItemCount` 为 0）；
     - 会话是 `source_missing` 且没有步骤（存档重放在删除行之后中断，或无法进行）。
     
     文案按情况：源文件还在时"由旧版解析器导入（源文件还在时会自动重新导入）"；源文件已删除且是第一或第三种情况时"从原始归档重新导入未完成或无法进行（启动时重试；doctor 列出无法重建的会话）"；其余"由旧版解析器导入且源文件已删除"。
7. **首次导入**：本机现有约 1.42 GB 数据，预计需要几分钟，进度通过 SSE 推到界面上。
8. **导入模式、立即扫描、手动导入**：
   - **两种模式**：`live`（默认）就是上面 1–7 步——`serve` 监视根目录、轮询，进程一直持有写锁。`manual`：`serve` 什么都不监视，空闲时**不持有写锁**，所以另一个终端里的 `ingest --once`、`rebuild`、`import`、`prune` 照常能跑；只有被要求扫描或导入时才拿锁，做完就放。配置 `ingest.mode: "live" | "manual"`（默认 `live`），`serve --manual` 强制手动；`--no-ingest` 是同一个开关的旧名字，保留。定时清理（`retention.auto`）和后台补索引只在 `live` 下运行（它们属于常驻的写入方）；`manual` 加 `retention.auto: true` 时不会自动清理，`doctor` 对此给出警告。
   - **立即扫描** `POST /api/ingest/scan`：立刻返回 202（`IngestJobResponse`：`started`、`job`），进度走已有的通道（SSE `progress`、`/api/status`），结果在 `job.scan`（`ScanSummary`：文件数、各结果的个数、会话数、出错的文件）。`live` 下把一次完整扫描排进正在运行的写入方（不等下一次轮询）。`manual` 下：拿写锁 → 打开写入方（和 `live` 用同一个 worker，HTTP 线程不解析文件）→ 扫描一遍 → 把补索引和重新脱敏做完（和 `ingest --once` 一样，因为之后没有后台任务接着做）→ 关掉写入方 → 放锁；结果和 `ingest --once` 相同（有测试对比两边的派生数据）。写锁被别的进程占着时返回 409（`writer_locked`，消息里有占用者的 pid），什么都不启动。
   - **一次只跑一个任务**：扫描进行中再请求扫描，不另起一个，返回正在跑的那个（`started: false`）；扫描和导入互相排斥，后来的返回 409（`busy`）。每次 `manual` 任务用一个新的写入方，但崩溃文件的隔离（第 5 步里的 worker 内存上限一条）记在常驻的 host 上，跨任务有效。手动模式的一次性写入方崩溃时不重启（任务记为失败，锁照常释放）；实时模式下 worker 崩溃后的重启定时器在停止和下一次启动时取消，所以崩溃后切换模式不会出现两个写入方。
   - **运行中切换** `POST /api/ingest/mode`（`{ "mode": "live" | "manual" }`，返回 `{ mode }`）：切到 `manual` 时停止监视，等正在读的那个文件提交完（最多 5 秒，之后终止 worker；事务保证不留半批），再放锁；切到 `live` 时拿锁（被占用返回 409，模式不变）并像启动时一样开始监视。`manual` 任务进行中切到 `live` 返回 409（`busy`）。**不持久化**：切换只对这次运行有效，下次启动仍按配置和启动参数——运行中的状态不该悄悄改掉用户写下的配置，而且 server 本来就不写配置文件。 扫描到一半被切走时，状态里的进度改回 `idle`，不留「扫描中」。
   - **手动导入** `agent-observer import <路径>...`（文件或目录，任意位置；`POST /api/ingest/import` 是同一件事）：
     - 只读 `.jsonl` / `.jsonl.zst` 的普通文件（`collectImportFiles`）：给的路径先解析符号链接，按**真实目标**的名字判断，所以名叫 `x.jsonl` 却指向别的文件的链接被拒绝；目录向下最多 8 层，只收这两种扩展名，目录里的符号链接一律不跟；一次最多 5000 个文件。没收进来的都有说明，不悄悄丢掉：深度限制之外有多少个目录没有搜、超出个数上限的有多少个文件，各记一条跳过。除此之外只读一种文件：子 agent transcript 文件名还是 `agent-<id>.jsonl` 时，它旁边的 `agent-<id>.meta.json`（同样只按普通文件打开，最大 1 MiB）。其余文件不打开。登记的路径是文件的 realpath。
     - 按**内容**识别是哪个 agent 的哪个会话（`sniffSessionFile`，读解压后开头最多 1 MiB、64 条记录）：有 `session_meta` 且 `payload.id` 是 UUID 的是 Codex rollout；记录带 `sessionId` 和 `type` 的是 Claude Code transcript，其中带 `isSidechain: true` 和 `agentId` 的是子 agent（文件名还是 `agent-<id>.jsonl` 时读旁边的 `.meta.json`）。文件名是 agent 自己的格式（`rollout-…-<uuid>.jsonl[.zst]`、`<uuid>.jsonl`）时会话 ID 取文件名里的，和在根目录下发现时一样，所以同一个会话的副本能认出来。`--agent claude-code|codex` 强制指定 agent（仍要能从内容或文件名得到会话 ID）。认不出来的文件跳过并说明原因（固定的几句话，不引用文件内容），不算失败。已知限制：第一条记录超过 1 MiB（例如开头就贴了大图）的文件认不出来，要用 `--agent` 并保持原文件名。
     - **怎么记**：`sources` 多一列 `origin`（`root` / `import`，迁移 0013）。每个 agent 有一个"导入来源"行（`root_path = 'import:<agent>'`，`origin = 'import'`），导入的文件挂在它下面；`FileCheckpoint.imported` / `DiscoveredFile.imported` 就是这一列。没有放在文件行上，是因为"这些文件从哪来"本来就是来源的属性：配置的根目录是一种来源，逐个点名导入是另一种，文件行的其余字段（role、codec、`native_session_id`）已经足够在以后还原出 `DiscoveredFile`（`fileOfCheckpoint`：根目录下的文件按路径分类，导入的文件按登记的字段），不需要再看路径形状。`rebuild`、从存档重建、doctor 都走这个函数。
     - 走普通流水线导入一次（Claude 写原始存档，建索引时脱敏，和扫描到的文件完全一样）。**不监视**：没有 `fs.watch`，状态固定为 `ended`（复制出来的文件 mtime 是新的，不能据此当成 live）。已知限制：导入的文件即使还在被写、每次扫描都读到新内容，会话也一直显示 `ended`，不会变成 `live`（想看 live 状态就把它所在的目录配成根目录）。之后的每次扫描都会带上它们：路径上还是那个文件就按 stat 判断，追加了内容就接着读；路径不在了、或者不再是它自己 realpath 上的普通文件（被换成符号链接、FIFO、目录，或上层目录被换成链接，见 §6 的「打开源文件」）时标 `missing`（会话读作 `source_missing`，数据保留，Claude 的还能从存档重建）；不因为它在配置的根目录之外。
     - **路径上换了内容**：导入的文件没有人跟着写，所以 stat 变了就重新读一遍开头、重新识别（明确再导入一次时不看 stat 也重新识别）：
       - 还是同一个会话、内容接着已导入的部分：照常追加。
       - 还是同一个会话、但已导入的前缀对不上了（被改写）：**扫描不接受**。登记标 `missing`（`last_error` 记 `the path no longer holds the file that was imported`，并记下这次的 stat，同样的字节之后不再看），已有的行和存档原样保留；只有用户明确再 `import` 这个路径时才按新内容重建这个会话。配置根目录下的文件没有这一条（它们本来就会被 agent 改写）。
       - 是**另一个会话**：旧登记让出路径（`markFileReplaced`：标 `missing`，路径改写成 `replaced:<文件 id>:<原路径>`，这不是文件系统路径，从不打开，也从不显示给用户：错误信息和 doctor 里显示原路径，doctor 把这类登记单独计数；它的会话读作 `source_missing`，行和存档保留），新内容作为它自己的文件和会话导入。Codex 也一样。
       - 不再是会话文件：登记标 `missing`，不读。
     - **只登记读过的文件**：导入时认出来、但已有别的文件代表这个会话的副本，只报告 `duplicate`，不留下登记（所以删掉这份副本不会影响以后的扫描；代表文件以后没了，要再导入一次这份副本才会接手）。从没读过内容的登记（`last_ingest_at` 为空）不参与「源文件缺失、版本落后时从存档重建」的检查。
     - **副本身份**沿用第 5 步的规则。Codex：导入的文件和根目录下发现的文件一起按线程 ID 归组，选一份主副本（最长的；一样长时根目录下的优先于导入的，再按原来的顺序），其余算重复（导入的副本不参与「live 的 `.jsonl` 优先」）。Claude（只对有导入文件参与的会话，包括导入的那份已经不在、但行还在的会话）用同一条规则：最长的那份代表这个会话；一样长时根目录下的优先，再是已经导入过的，再是最早登记的；所以根目录下出现一份更短的副本不会顶替更长的导入副本，而会话在根目录下继续写、超过导入副本时由根目录的文件接手。换了文件时和 Codex 一样把检查点转给新文件（`markFileSuperseded`，原始存档 `raw_chunks` 跟着检查点一起转），内容前缀一致就不重读；所以同一个会话导入两次、或导入之后又出现在根目录下，都不会重复计数；已导入的那份不在了、剩下的副本比它短时同样 held（不登记、不读，会话保持 `source_missing`）。没有导入文件参与的 Claude 会话行为不变。报告里这类文件记为 `duplicate`，并给出代表该会话的那个文件。
     - `rebuild`：导入的文件按登记的路径重读；全量 rebuild 的"整层重置"条件里，导入的文件不要求在配置的根目录下。
     - **serve 正占着写锁时**，CLI 不失败，而是把请求转给它：读配置里的端口，先看 `/api/status` 的 `pid` 是不是锁文件里的那个进程（不是就说明那个端口上是别的库的 server，不转），读数据库目录下的导入令牌 `server.token`（§6；读不到就报错。**同一个数据库目录下同时跑两个 server 不受支持**：后启动的会覆盖令牌文件，先启动的那个从此不再接受转交的导入），再 `POST /api/ingest/import`（绝对路径，带令牌），轮询 `/api/status` 等任务结束，最后用 `POST /api/ingest/import/report` 取完整的逐文件报告并打印。没有 server 应答时报错并说明谁占着锁。
     - **报告的大小**：任务状态（`/api/status` 的 `job.import`、每个 `progress` 事件）只留个数和前 50 条没有导入的文件（`skipped` / `duplicate` / `error`，每条原因最多 300 个字符），其余的条数记在 `omitted`；完整报告只保留最近一次导入的，只给带令牌来取的调用方（CLI）。
     - 给的路径在某个配置的根目录下、只是还没被扫描登记时，按那个根目录的文件登记（等于提前扫到它），不算导入来源。
     - 输出：找到的文件数、导入 / 未变 / 重复 / 跳过（带原因）/ 出错的个数、会话数。有出错的文件时退出码 1，只有跳过时是 0。`doctor` 显示配置的导入模式；配置的端口上有这个数据库的 server 在运行时（它持有写锁，或者——手动模式空闲时没有锁——认数据库目录下的令牌），在 `port` 一项里显示它**现在**的模式（运行中切换过、或用 `--manual` 启动时和配置不同）；以及导入的文件有多少个、其中多少个路径已不存在。CLI 转交导入后轮询时，server 连续 5 次不应答就报错退出（不会一直等），每次轮询都核对 `pid`，server 中途重启也报错，不会把新 server 的同号任务当成自己的。
9. **原始请求目录（§4.4）**：`index.jsonl` 像别的源文件一样按字节偏移记检查点（表 `raw_body_dirs`），每次扫描的最后读新增的行；实时模式下这个目录也在监视之内，它里面的变化只触发对它自己的读取；手动模式下随“立即扫描”一起读。每行读出请求和响应文件，拆块、算 hash，和检查点在一个事务里提交（每批最多 50 个调用或 8 MiB），提交后顺便挂链接。body 可以先于 transcript 到（先存着，会话的步写入时在 `commitBatch` 里挂上），也可以后到（提交时直接挂上），两种顺序、分多次追加、重复读，结果相同。然后看还没有内容的 body（等待中的和已放弃的）：文件的样子变了才重读，等待满 10 分钟的记为缺失。超过保留期限的索引行不读文件，只记一行 `expired`（所以 rebuild、派生层重置都不会把过期的 body 重新导进来，尽管文件还在）。**每次扫描的最后**（`serve` 启动时的首次扫描、之后的每次轮询扫描、`ingest --once`、手动模式的扫描任务）让存储把已超过期限的 body 内容清掉（§5.6）；清掉了东西时日志里有一行（清了多少次调用、释放了多少 blob），`ingest --once` 的输出里有 `rawBodiesExpired`。`ingest --once` 的那一行输出里还写明这一趟原始请求的去向：读了几行索引、存了几条、几条在等文件（调用不到 10 分钟）、几条文件不在（已放弃）、几条读到时就已过期、几条是以前清除过的（不再读）。这些数字数的是 body（行），不是索引行：索引里同一个 `request_id` 出现三次是一条。

### 5.5 实时推送

写入事务提交后，worker 把本批的变化发给主线程（50 ms 内的多批合并成一条 `changes` 消息，只带会话和最大序号，不带变化明细），主线程的 SSE hub（`packages/server/src/sse.ts`）收到后读一次 `change_log` 的新条目，按会话折叠成一个 `change` 事件推给所有客户端，不定时轮询数据库。
- 事件：`change`（`StreamChange`：`seq`，`sessions[]` 每项为会话 ID、revision、变化种类、涉及的轮 seq），`resync`（`StreamResync`），`progress`（最多每秒 4 次，不带 id；模式或任务状态变化时也发一次，并顺带读一次 `change_log`。负载是 `IngestProgress`（`phase`、`filesDone`、`filesTotal`、正在读的文件路径 `current`）加上当前的导入模式 `mode` 和被要求的任务 `job`（`IngestJobState`，§5.4 第 8 步）：扫描的任务带 `ScanSummary`（个数和出错文件的「路径: 原因」）；导入的任务带个数和最多 50 条没有导入的文件的路径、状态、原因，不带完整报告），以及每 15 秒一行注释心跳（同时补读没有通知的写入，例如标记文件缺失、rebuild）。`change` / `resync` 的负载只有 ID 和计数；`progress` 如上所述还带文件路径。都照样按 §6 脱敏。
- 事件 ID 就是 `change_log` 的序号。重连时按 `Last-Event-ID`（或 `?lastEventId=`）补发；太旧、已被清理，或比日志末尾还大（换了数据库）时发 `resync`；一次折叠涉及超过 200 个会话时也发 `resync`。
- 已知限制：Codex 的一步要等它的 usage 记录到了才发出（§4.2），所以单独的 `function_call` 在输出到达之前不会产生变化事件，运行中的工具调用不能实时看到。提前发出（先把调用挂到还没结束的步上、usage 到了再补）没有做，因为这一步的边界在 usage 到达之前还没确定：`unknown` 时代的文件在第一条 usage 是 `token_count` 时要按工具输出的位置把缓冲拆成几步（§4.2 的 `#marks`），`tur` 时代的 usage 记录还可能被随后的 `compacted` 拿走、这一步因此不存在；提前写入的步和调用的 seq 会和一次性导入的结果不一致，幂等矩阵（分块追加、CRLF）就不再成立。要做到需要一个不进派生数据的"进行中"通道（例如只经 SSE 发的临时事件），留作后续。
- 上限：每个客户端最多缓冲 256 帧，读得太慢、超出时清空缓冲、只发一个 `resync`；同时最多 32 个连接，再多的返回 503。重连落后超过 2 万条时直接 `resync`，不翻页补发。
- 客户端：`change` 只让涉及会话的查询失效（列表最多每秒一次），`resync` 让所有查询失效；连接断开期间退回每 5 秒轮询，重连后刷新一次。实测从追加到事件约 0.2–0.3 秒。

### 5.6 保留与清理

- 会话结构和统计永久保留。
- 超过 180 天的会话，或者数据库超过大小上限（默认 2 GB）时，删掉旧会话的大块内容和全文索引，状态改为 `pruned`，然后回收没有被引用的 blob，执行 `incremental_vacuum`。天数和上限都在配置里（`retention`，zod 校验：`pruneAfterDays`、按 agent 的 `agents.<agent>.pruneAfterDays`、`maxDbBytes`（≥ 16 MiB）、`auto`（默认 false）、`intervalHours`（0.25–720，默认 6））。
- **默认不自动清理**：清理删掉的内容无法再导入（源文件没变就不会重新读，raw_chunks 也删了），所以只在 `retention.auto: true` 或手动 `prune` 时执行。没有开启而 dry run 能释放空间时，界面顶部和 `doctor` 显示一行"清理可释放 X MiB（N 个会话）— 在配置中开启 retention.auto 或运行 agent-observer prune"。
- **`pruned` 状态**：只有新的写入（会话被续写）或 rebuild 才会离开 `pruned`；重启后第一次扫描、live / idle / ended 的状态同步都不改它（`setSessionStatus` 跳过），所以不会被反复清理，也不写 change_log。适配器升级触发的重建（§5.4.6）在源文件还在时从源文件重新导入，被清理的内容因此恢复一次（之后按策略可能再被清理）；源文件已删除的被清理会话没有存档可重放（raw_chunks 已删），保持 `pruned`。
- 以会话树（同一个 `root_session_id`）为单位：树里最后的事件早于期限才清理；超过上限时从最旧的树开始，直到估计的占用低于上限，live / idle 的树和 1 天内有事件的树不清理；某一批释放的空间不到上限的 1% 时停下（剩下的主要是永久保留的结构，继续清理没有意义）。没有任何时间戳的树按"现在"算，不当作最旧的。每 25 棵树一个事务：删掉文档、把内容块和工具调用的 blob 引用置空（预览保留）、删掉只属于这棵树的文件的 `raw_chunks`、状态改为 `pruned`（revision 加 1，写 `change_log`），再回收没有引用的 blob。源文件从不改动。
- `agent-observer prune [--dry-run]`：真正执行时拿写锁（`serve` 在 `live` 模式下它会拒绝，由 `serve` 按 `intervalHours` 定时在写队列里执行）；`--dry-run` 只读、不拿锁，输出条数和字节数。`doctor` 显示一次 dry run 的结果。
- **Claude 清理提醒**：只读取 `cleanupPeriodDays` 这一个键，按 Claude Code 的优先级取第一个设置了它的文件：managed settings（macOS 为 `/Library/Application Support/ClaudeCode/managed-settings.json`）> `settings.local.json` > `settings.json`（后两个在 projects 根目录的上一级，即 `~/.claude/`）；都没有时按默认 30 天。从不写入、不修改这些设置（Q16）。按每个 Claude 会话文件的修改时间加上这个期限算出删除时间，7 天内到期（或已过期、等 Claude Code 下次启动删除）的会话和源文件已删除的会话数显示在界面顶部（`/api/cleanup`）和 `doctor` 里，并说明归档里的内容会保留。提醒和清理提示只在数据变化（`change_log` 的最新序号变了）时重新计算，最多每分钟一次，此外每小时一次（期限随时间推移）；背后的 dry run 在只读连接上执行，每棵树之间让出事件循环，不会让服务卡住。
- 每次真正清理了文档之后，对 `search_docs` 执行一次 `optimize`（真实数据副本上约 0.8 秒），而不是让每个清理事务里的删除都去重写大段——后者在同一份数据上要 6 分钟以上。删除文档的事务同时在 `app_state` 记下 `search_optimize`，`optimize` 之后清掉；如果在两者之间崩溃，下一个打开数据库的写入方（`serve`、`ingest --once`、`prune`、`rebuild`，都先执行 `migrate`）先执行 `optimize`。
- dry run 的字节数是估计：树引用的 blob 和 raw_chunks 的存储大小，加上按文档数分摊的全文索引大小；和别的树共用的 blob 也算在内，所以可能偏大。真正执行时按大小清理的循环每个事务后重新量 `page_count - freelist_count`。迁移 0008 给所有 blob 引用列建了部分索引（否则删除每个 blob 的外键检查都要全表扫描；本机副本上从 4 分钟以上降到约 29 秒）；`PRAGMA incremental_vacuum` 要一直 step 到结束才释放全部空闲页（SQLite 方言把它当作有结果的语句执行）。
- 报告里的 `searchDocsRemoved` 是真正删掉的文档数（dry run 是现有文档数）。
- 已知限制：被清理的会话之后又被续写（resume）时，新的写入把状态改回 live / ended，旧内容仍然只剩预览。
- **预计体积**：现有数据导入后约 450–600 MB，之后每月增长约 80–100 MB。

**原始请求的保留**（§4.4，Q3）：`retention.rawBodies.maxAgeDays`（默认 30，`0` = 永久保留）。到期的清除是**自动**的，和 `retention.auto` 无关，也不需要运行 `prune`：每次扫描结束时（§5.4 第 9 步）检查一次，通常是一次索引查询、什么都不写；有到期的就在一个事务里把它们的内容丢掉——删掉各块和响应的引用，并只清扫这些 body 用过、现在没人引用的 blob（不做全库清扫）。它只动原始请求的内容，不碰任何会话数据。行本身留下（`status = expired`，以及请求 id、`query_source`、大小），界面上显示“已超过保留期限”；由它得到的东西留下：压缩提示词的文本（单独一个 blob，挂在 body 行上，不随内容过期）和“哪一次是生成摘要的调用”——生成摘要的那一次过期之后，即使同一个压缩的另一次调用的响应后来才到，结论也不变（§4.4）。最近一次清除的时间和数量记在 `app_state`，`doctor`、`/api/raw-bodies/status` 和设置页显示。`prune` 也做同样的事（第 0 步），`prune --dry-run` 报告会过期多少条、会释放多少 blob。期限按“这次调用算作发生的时间”计（§4.4：索引行的时间戳，没有或在未来时用第一次读到的时间）。导入时同样按这个期限判断：**第一次读到时就已经过期的**索引行不读文件，直接记为 `expired`，所以这种 body 没有压缩提示词（提示词只在 body 导入之后才过期时留得下来）。**目录里的文件从不删除**（Q7），所以数据库里过期不等于磁盘上没有了；改大期限只对之后的 body 生效，已经过期的不会回来。派生层重置对 body 没有影响（它们是存档层）。**会话被清理（prune）时**，它的 body 的内容——各块、响应、压缩提示词和搜索文档——随会话的内容一起清除，行标为 `pruned`（界面显示“会话已清理”），不会作为没人要的行留着；按大小清理时，一棵会话树能释放的字节数里算上了这些 blob。

**找回被清除的原始请求**：`expired` 是终态，改大 `maxAgeDays`（或把错了的时钟调回来）并不会让内容自己回来，但文件还在目录里（Q7）。`agent-observer rebuild --raw-bodies` 把状态是 `expired`、`request_missing`、`response_missing` 的 body 逐个再看一遍：按它算作发生的时间仍在当前期限之内、而且两个文件都读得出来的，重新读入并挂回原处（压缩提示词、哪一次是生成摘要的调用也随之恢复）；仍然超期的、文件不在的保持原样；`pruned` 的不恢复（那是会话被清理，不是过期）。输出各项的数目。它和别的 rebuild 一样要拿写锁（实时模式的 `serve` 运行时会被拒绝，提示同样）。`doctor` 在有过期或缺文件的 body 时提示这条命令，设置页的说明里也有。

**被清理的会话后来又被导入**（源文件回来了，或 rebuild）时，它的步回来了，body 仍然是 `pruned`、不再挂回；步上显示的原因是“会话已清理”而不是“未捕获”（按步的 message id 找到那条 `pruned` 的行）。

### 5.7 远端（以后再做）

- PostgreSQL 实现放在 `packages/storage-postgres`，用 Kysely 的 Postgres dialect，全文检索用 `pg_trgm`，大块内容存 `bytea`（或者换成对象存储的 BlobStore 实现）。
- 写入远端前经过 `Redactor` 脱敏：常见的密钥格式（API key、`gho_` / `sk-` 前缀、JWT、`.env` 里的值）替换成 `[REDACTED:<类型>]`；连接必须启用 TLS。
- 通过配置切换：`storage: { kind: 'sqlite', path }` 或 `storage: { kind: 'postgres', url }`。

## 6. Server API

| 接口 | 用途 |
|---|---|
| `GET /api/sessions?agent=&cwd=&status=&q=` | 会话列表；`agent` 为 `claude-code` 或 `codex`（其他值 400）；带 `q` 时走全文检索 |
| `GET /api/sessions/:id/tree` | 主会话和所有子 agent |
| `GET /api/sessions/:id/turns` | 轮列表 |
| `GET /api/turns/:id` | 一轮的完整链路：步、内容块预览、工具调用、hook |
| `GET /api/sessions/:id/curve` | 上下文 token 曲线和压缩标记 |
| `GET /api/compactions/:id` | 压缩详情 |
| `GET /api/sessions/:id/context?step=<seq>` | 第 N 步发出时模型实际看到的上下文 |
| `GET /api/headers/:id`、`GET /api/headers/diff?a=&b=` | 请求快照及其差异 |
| `GET /api/blobs/:ref` | 按需加载的大块内容 |
| `GET /api/raw?file=&offset=&len=` | 一条原始 JSON 记录：范围必须正好是一条已导入的记录（见下面「原始记录」），不是任意字节范围；不是已知记录或源文件已删除 404，源文件在上次导入之后变了 409 `source_changed` |
| `GET /api/stream`（别名 `/api/events`） | SSE（§5.5）：`change`、`resync`、`progress` 事件和心跳 |
| `GET /api/search?q=&agent=&cwd=&session=&kind=&from=&to=&limit=&cursor=` | 全文检索，返回 `SearchResponse`（`hits`、命中所在的 `sessions`、`nextCursor`）；`kind` 为 `block`、`tool_call` 或 `compaction_prompt`（压缩提示词，§4.4；这种命中的 `ref` 是压缩的 seq，`turnSeq` 是记录列表里列出它的那一轮），`limit` 1–200（默认 50） |
| `GET /api/cleanup` | Claude 清理提醒 `CleanupReminder`（§5.6） |
| `GET /api/sessions/:id/steps/:seq/raw-body` | 这一步的原始请求和响应（§4.4）：`RawBodyResponse`——`body`（`query_source`、thread、请求的参数和各块的大小与 blob 引用、响应的大小、从 body 算出的精确上下文 `exact`，其中 `priorResponseBytes` 是近似的那一部分）；没有时 `body: null` 并给出原因 `absent`：`not_captured` / `pending`（索引里有了，文件还没写出，在等） / `expired` / `file_removed` / `pruned`（body 在而内容不在时，`body.absent` 也带这个原因） |
| `GET /api/sessions/:id/steps/:seq/raw-body/request`、`…/response` | 还原后的整份请求（和发出去的一样：键的顺序、`cache_control` 的位置、数字的原文；不含 `metadata.user_id`，§4.4）或响应，`{ json }`；没有时 404 |
| `GET /api/compactions/:id/raw-body`、`…/request`、`…/response` | 压缩调用的同样三项，默认是生成摘要的那一次；`?call=<request id>` 指定这个压缩的另一次调用。`GET /api/compactions/:id` 的 `rawBody` 是生成摘要的那一次（`prompt` 是压缩提示词），`rawCalls` 是这个压缩的全部调用（按时间，各带 `summaryCall`）；有了它 `missing` 里不再有 `prompt` / `rawOutput` |
| `GET /api/raw-bodies/status` | 设置页用的 `RawBodiesStatus`：目录、是否存在、文件数和大小、没有索引行的 body 文件数、要设置的那一行（shell 和 settings 两种写法）、保留天数（0 = 永久）、最近一次自动清除（`lastExpiry`）、是否捕获过任何东西（`everCaptured`，会话页据此决定显不显示原始请求）、已读的索引行和读不懂的行数、已挂 / 未挂 / 过期 / 随会话清理 / 文件已不在 / 等待中的 body 数、最早和最新一条的时间、占用的字节 |
| `POST /api/ingest/scan` | 立即扫描一遍（§5.4 第 8 步）；202 `IngestJobResponse`；写锁被占 / 已有任务时 409 |
| `POST /api/ingest/mode` | 运行中切换导入模式，body `{ "mode": "live" \| "manual" }`；不持久化 |
| `POST /api/ingest/import` | 导入任意位置的会话文件，body `{ "paths": [绝对路径…], "agent"?: … }`；**要求导入令牌**（`authorization: Bearer <token>`，没有或不对 401）；202 `IngestJobResponse`，结果的个数和前 50 条在 `/api/status` 的 `job.import` |
| `POST /api/ingest/import/report` | body `{ "id": 任务号 }`，同样要求令牌；返回最近一次导入的完整 `ImportReport`（不是最近一次或还没结束时 404） |
| `GET /api/status` | `pid`；导入模式 `ingestMode`（`live` / `manual`）；`job`（正在跑或最近一次的扫描 / 导入：`IngestJobState`，`state` 为 `running` / `done` / `error`，没跑过为 null）；服务和导入状态 `ingest`（`manual` 空闲时 `running` 为 false）：`mode`（worker / 线程内）、`running`、`progress`（`IngestProgress`：`phase` 为 `scan` / `idle`、`filesDone`、`filesTotal`、`current`；启动后第一次扫描前为 null）、`lastError`（出错的文件之后成功导入时清空）、`restarts`、`searchBackfill`（补索引的进度）、`lastPrune`（最近一次清理的时间、会话数、释放的字节）；当前各适配器版本（`adapterVersions`） |

只监听 `127.0.0.1`，不向外发出任何请求；`Host` 头不是 `127.0.0.1:<port>` 或 `localhost:<port>` 的请求返回 403（防 DNS rebinding）。

**除了 `POST /api/ingest/*` 这几个接口，所有接口都是只读的 GET。** 在它们出现之前，浏览器里的任何网页最多只能让 server 读数据（而且读不到响应）；这几个接口会让 server 做事（扫描、切换模式、读指定路径的文件），所以必须保证别的网站的页面发不出来。浏览器允许跨站页面不经询问就发"简单请求"（GET，或 `text/plain` / 表单类型的 POST），所以下面每一条都是这种请求满足不了的：
- 只接受 POST，其他方法 405（`Allow: POST`）；
- `content-type` 必须是 `application/json`，否则 415；
- 必须带自定义头 `x-agent-observer: 1`，否则 403。JSON 类型和自定义头都会让浏览器先发 CORS 预检，而 server **不发任何 CORS 头**（预检得到 405、没有 `access-control-*`），跨源请求在浏览器里就被拦下；
- 带了 `Origin` 而它不是 server 自己的源（`http://127.0.0.1:<port>` / `http://localhost:<port>`；`null` 也不算）的 403；`Sec-Fetch-Site` 不是 `same-origin` / `none` 的 403。浏览器之外的客户端（CLI）两个头都不发；
- `Host` 白名单照常生效；
- body 最大 256 KiB，必须是 JSON 对象。**边收边限**：`content-length` 超过上限的在读 body 之前就返回 413；没有 `content-length`（分块传输）的逐块读，超过上限的部分不保留；再多读（并丢弃）最多 1 MiB，body 在这之内结束就正常返回 413，否则带 `connection: close` 返回 413 并不再读（还在发送的客户端可能先看到连接被重置）。内存占用不随 body 大小增长；
- `/api/ingest/import`（和 `/api/ingest/import/report`）另外**要求导入令牌**（见下面「信任边界」）：先查令牌，再读 body、再看任何路径，所以没有令牌的调用方对文件系统什么都探测不到（文件存在与否、是不是会话文件，回答都是同一个 401）。`paths` 是 1–1000 个**绝对路径**（相对路径、`~` 开头的整个请求 400）；只打开 `.jsonl` / `.jsonl.zst` 的普通文件，以及名叫 `agent-<id>.jsonl` 的子 agent transcript 旁边的 `agent-<id>.meta.json`（§5.4 第 8 步的规则，所以不会读 `~/.codex/auth.json` 或任何别的文件，名字像 `.jsonl` 的符号链接也骗不过去）；响应里只有个数和每个文件的状态（`imported` / `unchanged` / `duplicate` / `skipped` / `error` 和原因：识别失败的原因是固定的几句话，流水线出错的原因和 `status.lastError` 一样是错误消息），**从不返回文件内容**；路径和其他字符串一样经过脱敏；
- 同一时间只跑一个扫描或导入。

每条都有测试（跨源 `Origin`、缺自定义头、错误的 content-type、错误的 `Host`、对这些路由发 GET、预检没有 CORS 头、分块的超大 body、没有令牌的导入）。页面自己的请求是同源的 JSON POST 加自定义头。

**信任边界。** 上面的防护挡的是浏览器里别的网站的页面；本机的非浏览器进程（任何能连 `127.0.0.1` 的本地用户）不受它们限制。所以按接口能做什么分两级：
- **读，以及触发扫描 / 切换模式**：信任回环上的客户端，和以前一样（读接口本来就对它们开放；扫描和切换不接受模式以外的任何输入，做的事和 `serve` 自己会做的一样）。
- **导入**会让 server 去读调用方指定的路径，所以要求调用方证明自己读得了这个用户的文件：`serve` 启动时生成一个随机令牌（32 字节），写到数据库目录下的 `server.token`（权限 0600；先用 `wx` 写一个新文件再 rename 过去，所以文件从不为空、从不对别人可读；每次启动换新，正常退出时删除，只删内容还是自己那个令牌的文件）。`POST /api/ingest/import` 和 `/api/ingest/import/report` 要求 `authorization: Bearer <令牌>`，按常数时间比较，不对就 401。`agent-observer import` 转交时读这个文件；网页不提供导入，也拿不到令牌。同一个数据库目录下先后启动两个 server 时，后启动的覆盖令牌文件，先启动的那个就不再接受转交（重启它即可）。

**打开源文件**（`packages/source/src/open.ts`，导入、之后的每次扫描、查看原始记录都只走这一个入口，配置根目录下的文件和导入的文件都一样）：一个路径登记时是 transcript，之后可能被换成别的东西，所以每次打开都重新检查：`lstat` 必须是普通文件；用 `O_NOFOLLOW`（lstat 之后才换上来的符号链接不跟）和 `O_NONBLOCK`（换上来的 FIFO 不会卡住 open）打开；对打开的描述符 `fstat`，必须是普通文件，而且就是 lstat 看到的那个（dev / ino 相同）；导入的文件还要求 `realpath(路径) === 路径`（登记的就是 realpath，所以上层目录被换成链接也通不过）。通不过的文件按不存在处理：标 `missing`、会话读作 `source_missing`、数据保留，**从不读取**。副作用：配置根目录下本身是符号链接的 transcript 文件不再被导入（根目录自己或上层目录是链接不受影响）。

**原始记录**（`/api/raw`）只给已导入的整条记录，不能当成按偏移读文件的接口：
- 先查原始存档（Claude）：存档里有这一段就只从存档给，源文件根本不打开；
- 否则（Codex，或存档已被清理）回源文件读，要同时满足：
  - 请求的范围是数据库里**某一行记下的 raw ref**（同一个文件、同样的偏移和长度；在这个文件所属会话的各张派生表里查），而且落在已提交的偏移之内；
  - 文件登记的状态是在的（`missing` 的不读：它的路径上可能是别的东西，拒绝它的那次扫描记下的正是那个东西的 stat；`superseded` 的 ref 已经转到接手的副本上）；
  - 文件通过上面的打开检查，并且 dev / ino 还是检查点里记下的那个文件（路径上换成另一个普通文件，不论是复制的还是硬链接的，都不读）；
  - 再按文件的来源分两种：
    - **配置根目录下的文件**：只要求文件不短于已提交的偏移。agent 一直在往这些文件里追加，追加不能挡住已经读过的记录（按「和检查点完全一致」来要求时实测：每 2 秒追加一次有 4% 的请求失败，每秒 2 次 20%，每秒 10 次 61%，手动模式下到下一次扫描之前 100%）。代价：根目录下的文件被**原地改写**后，在下一次扫描把这个会话重建之前，已知 ref 上读到的是这个文件自己的新字节（和加这些规则之前一样）。另外，配置的根目录是被信任的位置：根目录下 transcript 路径上换成了别的文件（另一个 inode）时，扫描之前不读它，但下一次扫描会把它当作被改写的 transcript 重新导入（一直如此），之后它的内容就是这个会话的内容。
    - **导入的文件**：必须和检查点**完全一致**（大小、mtime、ctime 都和导入最后一次看到它时相同）。导入的文件没有人跟着，变了就不能假定偏移上还是原来的记录；同一个 inode 被原地改写也不读，即使把 mtime 改回去（ctime 会变）。所以导入的文件在上次导入之后有任何变化（包括追加）时，它的原始记录在下一次扫描（或再导入）之前取不到；手动模式下没有自动的扫描，要等用户点「立即扫描」。
  - **检查点跟上新 inode 的情况**（§5.4 第 3 步：`holdsBack` 的文件、会话还 live、上次 flush 不是 final）：路径上换成另一个 inode 时，扫描在下面四条都成立时认为“还是同样的内容”，把检查点的 dev / ino / size / ctime 改成新文件的，上面那条 dev / ino 检查之后就以新文件为准：文件不短于已提交的偏移；文件开头 min(4 KiB, 已提交偏移, 文件大小) 字节的 SHA-256 等于检查点的 head hash；已提交偏移之前紧挨着的 min(4 KiB, 已提交偏移) 字节的 SHA-256 等于尾部指纹；已提交偏移之后没有完整的行（最多多出半行）。只比这些：已提交范围中间的字节不比较，mtime 也不比较（检查点里本来就没记）。
  - 两种来源都有的残留情况：文件中间某一行被原地改成**等长**的另一行，大小不变、开头 4 KiB 和已提交位置之前的 4 KiB 也没变，扫描判定为没有新内容（只记下新的 stat），之后这条 ref 上给出的是改写后的那一行。读到的仍然只是这个登记文件自己的内容，不会是别的文件。上一条的换 inode 同样有这个残留：换上来的文件只要开头和已提交位置之前的这两段相同、中间不同，检查点也会跟上它，之后 ref 上给出的是新文件的字节（行还是原来导入的那些，直到 rebuild 或文件被判定为改写）。
- **取不到时说明原因**：记录是已知的、文件也在，只是和上次导入时不一样了（上面两种来源里任何一条没通过，或者 ref 上现在不是完整的一行）→ `409`，code `source_changed`，消息「源文件在上次导入之后有变化，下一次扫描后可以查看原始记录」。范围不是已知的记录、源文件已删除（且没有存档）→ `404`，消息以「原始记录不可用」开头。页面按原样显示这两句；409 时带「重试」按钮，手动模式下加一句「点『立即扫描』」；不自动重试，但收到变化事件或一次扫描 / 导入结束时，会重新请求正显示着错误的原始记录，所以通常不用手动点。
- 两种情况下范围都必须**正好是一行**：起点是行首（偏移 0 或前一个字节是换行）、中间没有换行、后面紧跟行结束符；行内的一段、跨行的范围、猜出来的长度都返回 404。（从存档给的只要求这一条：存档里的字节就是导入时读到的原文，不会再变。）显示时隐藏 `creator_user_id`、`creator_account_id`（Codex `session_meta`）、`userEmail` 这类账号字段（键列表 `PRIVATE_KEYS` 在 `packages/model`）：
- 返回的 JSON 删掉这些键。
- 从这些字段的值里提取**原子值**：其中的邮箱地址和 UUID；整个值是单个 token（不含空白）时取整个值。Claude Code 的 `session_context.userEmail` 是一整段话，只取其中的地址。
- 导入时把学到的值随批次提交（`IngestBatch.privateValues`），存储按并集保存在 `app_state`（键 `private_values`），跨所有文件和会话（包括子 agent）有效，不经任何 API 返回。
- server 每个请求读取这组值，在所有输出里替换：所有 JSON 响应（会话、树、轮、轮详情、工具输入输出、请求快照、搜索结果）的每个字符串、`/api/raw`、`/api/blobs`（UTF-8 文本按文本替换；其他编码和二进制按 latin1 逐字节视图替换其中的 ASCII 形式；和所有 `/api/*` 响应一样是 `no-store`）。邮箱和 UUID 不区分大小写；邮箱替换成 `[redacted:email]`，邮箱的本地部分（@ 之前，≥ 6 个字符、不是 admin/info/user/test/support/contact 这类常见词）单独出现（边界见下一条）时也替换成 `[redacted:email]`；其他值替换成 `[redacted:account]`。
- 按值的形状而不是键名判断标识符（键名 `id`、`ref`、`cursor` 也会出现在工具输入和原始 JSON 里）：整个字符串符合标识符语法（`isIdValue`：我们的会话 / 实体 ID `claude|codex:<uuid>[/agent-x][#t3]`、列表 cursor `<ms>|<会话 ID>`、40–64 位 hex hash、UUID、按真实字母表的原生 ID：`toolu_` / `msg_` / `req_` 加 20–40 个字母数字，`agent-` 加 `a?` + 16–17 位 hex；子 agent 段同样）时不替换本地部分，但账号值整体出现时照样替换；其他字符串不论键名都照常替换。本地部分的边界：只有紧挨着的 ASCII 字母算连成一个词（`x<本地部分>`、`<本地部分>x` 不替换，以免误伤）；数字、标点、`+`、`%`、字符串首尾都是边界，前面是百分号转义（`%2F`、`%40`、`%2B`，转义里的 hex 字母不算）也是——所以 `feature-<本地部分>`、`toolu_<本地部分>`、`a+<本地部分>`、`%2FUsers%2F<本地部分>%2Fx`、`1<本地部分>`、`<本地部分>2026` 都会替换，真实 ID 靠上面的语法保留。所以本地部分恰好是 `claude`、`agent`、`codex` 这类词（这几个也在常见词表里）或出现在 ID 里时，会话 ID 和链接仍然可用。
- 本地部分和主目录名相同时，路径里的这一段也会被替换：`cwd` 和文件路径显示为脱敏后的值；`?cwd=` 过滤在 server 端按未脱敏的原值匹配。
- 另有**账号来源**（`packages/server/src/account-sources.ts` 的 `AccountSource`）：server 把各来源的值（同样拆出原子值，整条也保留）并入这组值，只在内存里，不入库、不写日志、不经任何 API 返回；这组值在进程生命周期内只增不减（新值并入，从不替换），所以退出登录或切换账号后，旧账号的值仍然被替换；`doctor` 只显示条数，不显示值。来源有两个：
  - 配置 `privacy.extraValues: string[]`（`~/.agent-observer/config.json`，zod 校验：每条 4–500 个字符，最多 1000 条），用于不在任何账号字段里的值，例如在提示词里亲手写过的邮箱。
  - Claude 账号：`~/.claude.json`（可用 `privacy.claudeJsonPath` 改路径）里 `oauthAccount` 的 `emailAddress`、`accountUuid`、`organizationUuid`，用同样的原子拆分，文件其余内容解析后立即丢弃。不论启用了哪些来源都读，所以只导入 Codex 的库也会替换 Claude 的账号值。启动时读一次，之后每个轮询周期只 stat，mtime 变了才重读。文件不存在时静默跳过（`doctor` 显示 found/missing 和条数）；读取或解析失败（例如写了一半）时保留上一次的值、不更新记下的 mtime，下个周期重试。
  - **刻意不读 `~/.codex/auth.json`**：它存的是 OAuth / API token，为了替换一个邮箱去打开凭据文件不值得这份暴露面；任何代码路径都不打开它（有测试断言）。所以 Codex 的登录邮箱不会被自动识别——只导入 Codex 而正文里出现了这个邮箱时，要把它写进 `privacy.extraValues`，`doctor` 会提示这一点。Codex 的账号 id / user id 在记录的账号字段里，照常由导入学到。
- 被截断切开的值也替换（只看字符串两端，所以正文中间碰巧和某个值开头一样的一串字符不受影响；预览、截断的正文和搜索片段都会在值的中间切开）：
  - 字符串以某个值的开头（≥ 8 个字符，可在结尾的 `…` / `...` 之前）结束：UUID 等账号值总是替换；邮箱要包括 `@`（`jdoeexample@gm`）。只有邮箱本地部分的开头（`jane.roe.d`）只在字符串看起来被截断时替换——以 `…` / `...` 结尾，或长度正好是代码里的某个截断上限（`CUT_LENGTHS`：200 提示词预览 / 输入摘要 / hook 预览，500 第一条提示词，512 `PREVIEW_CHARS`，2000 错误信息，2048 文档里的工具输入，16 Ki 文档正文，64 Ki Codex 额外输出）——并且开放一侧是词边界。
  - 字符串以某个值的结尾开始（可在开头的 `…` / `...` 之后）：UUID 等账号值 ≥ 8 个字符就替换；邮箱要越过 `@` 至少包含本地部分的一个字符（`e.dev@corp.example`），只是域名（`gmail.com…`）不替换。
  - 邮箱、UUID 不区分大小写，其他值区分，和整值的规则一样。
- 读取这组值失败、且本进程还没成功读到过时，`/api/*` 返回 500（"privacy filter unavailable"），不输出未脱敏的数据。
- 搜索（`/api/search` 和 `/api/sessions?q=`）**按脱敏后的文本匹配**：只匹配 API 会显示的内容。server 把当前这组值（导入学到的、`privacy.extraValues`、账号来源）放进 `SearchFilter.privateValues`；store 对每个候选（trigram 候选和短词 LIKE 的候选都一样）先用 `redactValues` 替换正文，再按所有词核对，片段也从替换后的正文截取。所以账号值的任何一段（`<johndo`、`e.com>`、`jo hn do`、混合大小写、短语）都不命中——那段文字显示为 `[redacted:email]` 等；跨越值边界的部分匹配也不命中，不能逐个字符试出值。新并入的值对下一次查询立即生效。索引本身也是脱敏后的文本（§5.3），所以重新脱敏做完之后，账号值的一段不会成为候选，响应时间和一页能填多满也不再取决于值在哪里出现，这条侧信道就关闭了。从一个值被学到（导入学到、配置里新加、账号来源变化）到重新脱敏做完之间有一个短窗口：旧文档还带着这个值的 trigram，查询结果仍按脱敏后的正文核对所以不显示也不命中，但候选数和响应时间可能还和值有关；窗口长度就是重新脱敏所需的时间（真实数据副本上一个出现在 3155 个文档里的值约 0.65 s，architecture.md §7）。`serve` 在 worker 里后台做，`ingest --once` 和 `rebuild` 在退出前做完。查询时脱敏是第二层，覆盖这个窗口。
  - 预检只拒绝包含完整账号值或邮箱本地部分的查询（直接返回空结果）；`test`、`mail`、`.com`、`example` 这类普通词照常搜索，只找到它们在值以外的出现。
  - 每页最多核对 25 × 200 个候选；候选大多落在账号值里时，这一页可能少于 `limit` 条（甚至为空），但仍带 `nextCursor`（store 返回的 `continueCursor`，指向最后核对过的候选之后），继续翻页就能找到更早的真实命中；只有 `nextCursor` 为 `null` 才表示没有更多命中。
- 解析时 Claude 适配器也会在渲染的附件文本里替换同一文件里已见到的值；无法识别的记录（含 `system/*`）先去掉账号字段、替换这些值再存成文本。

返回值即 `packages/model` 里 `api.ts` 的类型：`/api/sessions` 返回 `SessionListResponse`（`sessions`、`nextCursor`；带 `q` 时另有 `hits: SearchHit[]`），支持 `limit`、`cursor`、`roots=false`，`status` 可用逗号分隔多个值；`tree` 返回 `SessionNode[]`（传子 agent 的 ID 也返回整棵树）；`turns` 返回 `Turn[]`；`turns/:id` 返回 `TurnDetail`；`curve` 返回 `ContextCurve`（`points: CurvePoint[]`，每步一个；`compactions: CurveCompaction[]`，包括之后还没有请求的压缩；`contextItemCount`；会话不存在 404）；`compactions/:id` 返回 `CompactionDetail`（ID 是 `<sessionId>#k<seq>`，格式不对 400）；`context?step=N` 返回 `ContextSnapshot`（缺 `step` 或不是十进制非负整数——`1e1`、`0x1` 也算——400，步不存在 404）；`headers/diff` 返回 `HeaderDiff`（缺 `a` 或 `b` 400）；`headers/:id` 返回 `RequestHeader`；`blobs/:ref` 返回原始字节（能按 UTF-8 解码时为 `text/plain`）；`raw` 返回 `{ ref, json }`，`json` 经过账号字段过滤，不返回未过滤的原文。错误统一为 `ApiError`（400 参数错误，包括无效 cursor 和非法的 URL 转义；403 Host 不对；404 不存在，`/assets/` 下不存在的文件也是 404 而不回退到 index.html；501 尚未实现）。带 `q` 时最多在 1 万个（按过滤条件的）最近会话里找命中所在的会话，找不到会话的命中不返回；`q=` 和 `/api/search` 用同一个全文索引。没有配置事件源或清理提醒的 app（测试）对 `/api/stream`、`/api/cleanup` 返回 501。

## 7. 界面

**会话列表**：按项目（cwd）分组，用 agent 标签区分来源，显示状态（live / 已结束 / 源文件已删除 / 已清理）、模型、轮数、总 token、压缩次数。支持过滤（状态、agent）。首次导入时顶栏显示导入进度（已处理 / 总文件数），以及实时状态（● live / ○ polling；手动模式下显示“手动”）。

**导入控制**（顶栏，§5.4 第 8 步）：状态指示旁边是“实时 / 手动”开关，切换即 `POST /api/ingest/mode`；悬停提示写明切换只对这次运行有效、不保存，下次启动仍按配置 `ingest.mode` 和 `serve --manual`。再旁边是“立即扫描”按钮：扫描进行中禁用并显示进度（“扫描中 4/12…”），结束后显示结果（已导入 / 未变 / 错误的个数）；被拒绝时（写锁被别的进程占着、已有任务）或任务失败时，原因完整地显示在顶栏下面的一条可关闭的横幅里（不截断、可换行）。顶栏的标签只写“local”（页面现在能触发扫描，不再标 read-only）；手动模式下空的会话列表提示去点“立即扫描”。任务结束时页面刷新一次数据，所以手动模式下扫描完也能看到新内容。

**全文搜索**：顶栏的搜索框跳到结果页（`#/search?q=`），可按 agent 和种类（文本 / 工具调用）过滤，按会话分组显示脱敏后的片段；点一条命中打开会话并跳到那一轮、那一步或那个工具调用（`#/session/<id>?turn=&step=&call=`）。

**清理提醒**：Claude 会话的源文件快到 `cleanupPeriodDays` 期限，或已被删除时，顶部显示一条横幅（可展开列出会话）；被清理（pruned）的会话在会话页显示说明。

**详情面板（Codex）**：只有 `encrypted_content` 的推理显示"加密，未记录"；工具调用下列出执行的命令（退出码、耗时、输出）和 apply_patch 的文件改动（diff 着色）；请求快照列出 turn_context 里的 approval / sandbox 策略。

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
1. **触发**：自动还是手动，压缩前 token 数占上下文窗口的比例，耗时。窗口大小：Codex 取记录里的 `model_context_window`；Claude Code 的记录里没有，读取时按模型 ID 查一张小表（`packages/model/src/context-window.ts`，取最长前缀匹配，带日期的 ID 和 `us.anthropic.` 这类云厂商前缀也能匹配；Fable 5/5.1、Mythos 5.1、Opus 4.6–5.5、Sonnet 4.6/5/5.5、Haiku 5.5 为 1M，Haiku 4.5、Opus 4–4.5、Sonnet 4/4.5、Claude 3.x 为 200K）。1M 变体：模型 ID 带 `[1m]` 后缀即 1M；`context-1m` beta 请求头不进记录，所以观测到的上下文超过表中窗口（或未知模型超过 200K）时按 1M 算。查不到就显示“–”。按读取时推导，不需要重新导入
2. **被压掉的内容**：被遮蔽的那段上下文，在记录列表中淡化显示，可以跳转
3. **摘要**：Claude Code 显示摘要原文；Codex 标注"加密，未记录"。压缩提示词：捕获到这次压缩调用的原始请求时（§4.4）显示真正的提示词（预览加“显示全文”），下面逐个列出这次压缩的调用（不止一次时标出“生成摘要的那一次”）：请求（按块）和模型返回的原始摘要响应（模型的原文；上面 transcript 里的 Summary 是 Claude Code 包装过的）。某次调用的内容已经不在时显示原因（已超过保留期限 / 文件已不在 / 会话已清理），不留空白。没捕获到时 Claude Code 显示“未记录（开启‘原始请求’后，新的压缩会记录提示词）”，Codex 显示“未记录（Codex 不提供请求内容）”
4. **前后对比**：两侧并排显示压缩前后的上下文，标出原样保留的内容，以及 token 的变化

**原始请求**（仅 Claude Code，§4.4）：
- **没用这个功能的人什么都看不到**：`/api/raw-bodies/status` 说从来没有捕获过任何东西（没有目录，或一行索引都没读过）时，步的详情里不显示任何关于原始请求的内容，也不为每一步发请求；入口只有顶栏的“原始请求”链接（设置页）。
- 捕获过之后，详情面板里选中一步时多出“原始请求”和“原始响应”两节：请求显示大小、`query_source`、thread（`create` 完整上下文 / `continue` 只有新增）、各项参数，以及 system / tools / messages 三组，每组显示块数和大小，展开后逐块按需加载；“显示原始 JSON”给出还原后的整份请求。这一步没有 body 时只有折叠的一行“原始请求：无（未捕获 / 已超过保留期限 / 文件已不在 / 会话已清理）”，点开才是完整的说明。文件还没写出时这一行写“等待文件写出”。
- “第 N 步的上下文”下面多一行**精确**数字（取自原始请求：消息条数和字节数、system 字节数、工具定义个数和字节数——字节数按各块去掉 `cache_control` 之后的紧凑 JSON 计；`continue` 请求里来自此前各次响应的那部分单独标出，是近似值；thread 链不完整时注明偏小），并写明上面的 estimate / items 是按 transcript 估算的。
- 顶栏的“原始请求”链接打开设置页（`#/raw-bodies`）：是否在接收、要复制的那一行（shell 配置和用户级 settings 两种写法，目录不存在时带上 `mkdir -p`）、“agent-observer 不会替你设置”、“可能随 Claude Code 版本变化”、目录的路径 / 文件数 / 大小和“从不删除或修改这个目录里的文件，由你自己清理”，以及已导入的各项计数、保留天数（到期自动清除、设为 0 永久保留、清除的只是数据库里的内容）和上次自动清除的时间。说明里写明：把期限改大不会让已清除的内容自己回来，文件还在的话运行 `agent-observer rebuild --raw-bodies`。
- 搜索页的类型筛选多一项“压缩提示词”；这种命中的链接是 `#/session/<id>?turn=<seq>&compaction=<seq>`，打开后选中那个压缩并停在“摘要”标签页（提示词在那里）。

**实时模式**：会话还在运行时（状态 `live`），新的步骤会自动追加到列表末尾。记录列表顶上有“跟随最新”开关：打开时 SSE 带来的新行会滚动到可见处；手动向上滚动（离开末尾）会自动关掉。开关按浏览器记在 localStorage（读写都包在 try/catch 里，存储不可用时默认打开）。

## 8. 里程碑

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| M0 | monorepo 脚手架、模型类型、仓储接口、契约测试框架、fixture 收集和脱敏脚本 | `pnpm test` 能跑通 |
| M1 | SQLite 实现（建表迁移、BlobStore、检查点）、Claude Code 适配器、增量导入、会话列表、记录列表和详情面板 | 能完整浏览本机任意一个 Claude Code 会话，包括子 agent；契约测试通过 |
| M2 | 压缩建模、`context_items`、上下文曲线、压缩详情四个标签页、请求快照 diff | 那个 208k → 12k 的会话能完整看清压缩经过 |
| M3 | Codex 适配器（含 `.zst`、`archived_sessions`、改写和迁移识别） | 本机全部 Codex 会话导入成功，能在同一个界面里浏览，包括压缩 |
| M4 | 实时跟随、SSE、全文检索、保留与清理、Claude 清理期限提醒 | 正在运行的会话，新步骤会在 1 秒内出现 |
| v2 (a) | Claude Code 的原始请求和响应（`OTEL_LOG_RAW_API_BODIES`，§4.4）：步上的原始请求 / 响应、压缩提示词和原始摘要、精确的上下文数字、设置页、30 天保留。Codex 不提供请求内容，不在这一项里 | Claude 压缩的 `missing` 里不再有 `prompt` / `rawOutput`；已完成 |
| v2（其余） | PostgreSQL 实现和 Redactor | PostgreSQL 实现通过同一套契约测试 |
