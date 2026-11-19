# agent-observer 技术架构与代码结构

本文讲"代码怎么组织、运行时怎么跑"。产品决策、数据模型和存储设计见 `design.md`，表结构见 `schema.sql`。

## 1. 技术栈

| 领域 | 选型 | 说明 |
|---|---|---|
| 运行时 | Node ≥ 24 | 内置 `node:sqlite`、`zlib.zstd*`、`fs.watch`，后端尽量零原生依赖 |
| 语言 | TypeScript（strict），ESM | 全仓库统一一套 `tsconfig.base.json` |
| 包管理 | pnpm workspace | 本机 pnpm 11.7 |
| 构建 | tsdown（库和 CLI）、Vite（前端） | 与 deepseek-harness 一致 |
| 数据库访问 | Kysely | SQLite 用自写的 `node:sqlite` dialect；以后 PostgreSQL 用官方 dialect |
| HTTP | Hono（运行在 `@hono/node-server` 上） | 轻量，内置 SSE 支持 |
| 运行时校验 | zod | 校验 API 参数和配置文件；不用来解析 transcript（太慢，适配器手写容错解析） |
| 前端 | React 19、TanStack Query、TanStack Virtual、Tailwind | 记录列表很长，必须虚拟滚动 |
| 图表 | 轻量 SVG 自绘（上下文曲线只是一条折线加标记点） | 不引入图表库 |
| 测试 | vitest | 单元测试、契约测试、fixture 快照测试 |
| 代码规范 | Biome（lint 和 format） | 一个工具管两件事 |

## 2. 包与依赖关系

```
                         ┌──────────┐
                         │  model   │  纯类型：实体、ObsEvent、RawRef
                         └────┬─────┘
          ┌──────────────┬────┴─────────┬───────────────┐
          ▼              ▼              ▼               ▼
   ┌────────────┐ ┌─────────────┐ ┌────────────┐ ┌────────────┐
   │   source   │ │ adapter-*   │ │  storage   │ │    web     │
   │ 文件发现/读取│ │ 原始行→事件  │ │ 接口+契约测试│ │ (只用类型)  │
   └─────┬──────┘ └──────┬──────┘ └─────┬──────┘ └────────────┘
         │               │        ┌─────┴────────┐
         ├───────┬───────┘        ▼              ▼
         │       ▼         ┌──────────────┐ ┌──────────────────┐
         │ ┌──────────┐    │storage-sqlite│ │storage-postgres  │
         │ │  ingest  │───▶│   (v1)       │ │   (以后)         │
         │ └────┬─────┘    └──────┬───────┘ └──────────────────┘
         │      │                 │
         │      ▼                 ▼
         │ ┌────────────────────────┐
         └▶│        server          │  组装：选存储实现、起 worker、HTTP/SSE
           └───────────┬────────────┘
                       ▼
                 ┌──────────┐
                 │   cli    │  解析参数、读配置、启动 server、打开浏览器
                 └──────────┘
```

**依赖规则**（用 Biome 的 `noRestrictedImports` 或 dependency-cruiser 检查）：
- `model` 不依赖任何包。
- `adapter-*` 只依赖 `model`，不碰文件系统和数据库：输入是一行行的 `RawRecord`，输出是 `ObsEvent`，所以可以纯用 fixture 测试。
- `source` 只依赖 `model`，不知道记录内容的含义。
- `ingest` 依赖 `model`、`source`、`adapter-*` 和 `storage`（接口），**不依赖任何具体的存储实现**。
- `storage-sqlite` 依赖 `model`、`storage`，以及 `source`——只为一件事：查看原始记录（`getRaw`）要回源文件读，而打开源文件只有 `source/open.ts` 这一个入口（下面 §3.2），存储实现不自己 `open`。图里没有画这条线。
- `server` 依赖 `model`、`source`（默认根目录、清理提醒）、`storage`、`storage-sqlite` 和 `ingest`；只有 `server` 知道用的是哪个存储实现。
- `web` 只从 `model` 引入类型和纯函数（例如 `decodeContentFlags`），通过 HTTP 和后端通信。

## 3. 各包代码结构

### 3.1 `packages/model`

```
src/
  ids.ts            会话 ID 的构造和解析：claude:<uuid>、codex:<uuid>、claude:<uuid>/agent-<id>
  raw.ts            RawRecord、RawRef、DiscoveredFile（imported：手动导入的文件）、importRootPath（导入来源的 root_path）
  adapter.ts        Adapter（`holdsBack`：解析器会不会在文件还可能增长时扣住输出）、Parser（`flush(final)`：文件不会再长时把扣住的发出来）、ParseContext 接口（适配器实现，ingest 消费）
  events.ts         ObsEvent 可辨识联合类型（按 type 区分）
  entities.ts       Session、Turn、Step、ContentBlock、ToolCall、HookRun、Compaction、ContextItem、RequestHeader
  usage.ts          Usage 和 token 的合并、求和工具函数
  context-window.ts Claude 模型 ID → 上下文窗口大小的表（[1m] 后缀、观测值超过 200K 按 1M；design §7）
  privacy.ts        账号字段、redactValues / maskEdges（截断切开的值）、CUT_LENGTHS（design §6）
  api.ts            server 与 web 共用的接口响应类型（含 IngestMode、IngestJobState、ScanSummary、ImportReport）
  index.ts
```

### 3.2 `packages/source`

```
src/
  roots.ts          默认根目录：~/.claude/projects、~/.codex/sessions、~/.codex/archived_sessions
  discover.ts       扫描根目录，识别文件角色（main / subagent / subagent_meta），读取会话 ID
  watcher.ts        fs.watch 加定时 stat 兜底，发出 FileChanged 事件，带防抖
  reader.ts         从给定偏移读取，按换行切分，保留半行；返回 RawRecord[] 和新的偏移；
                    linesFromBytes 对内存里的存档原文做同样的切分
  zstd.ts           .zst：帧头里的解压后大小（zstdContentSize）；流式解码（zstdPieces）、按行流式读并记下
                    head hash / 各块末尾的尾部指纹（ZstdLines）、前缀探测（zstdProbe）、完整校验（zstdValidate）
  fingerprint.ts    head_hash、tail_fp 的计算（文件和内存字节两种）
  identity.ts       判断文件是被追加还是被改写；Codex 同一线程的多份副本（.jsonl / .zst / archived）排序选主副本
                    （pickCodexPrimaries：最长优先，live 且更新的 .jsonl 最先；candidates 是解码失败时的后备顺序）
  import.ts         手动导入（design §5.4 第 8 步）：collectImportFiles 把给的路径变成 .jsonl / .jsonl.zst 普通文件的列表
                    （按真实目标判断、目录里的符号链接不跟、别的文件不打开）；sniffSessionFile 读文件开头，按内容识别 agent 和会话
  raw-bodies.ts     原始请求目录（design §4.4）：按索引给的纯文件名和种类（.request.json / .response.json）读 body 文件（readRawBodyFile，走 open.ts）、文件的样子（rawBodyFileSig）、目录里的名字（listRawBodyDir）和目录自己的 mtime（rawBodyDirMtime）、文件数和大小（rawBodyDirStats）；只读，从不写
  open.ts           打开源文件的唯一入口（design §6）：lstat 必须是普通文件，用 O_NOFOLLOW | O_NONBLOCK 打开，fstat 再确认
                    是同一个普通文件；导入的文件（exact）还要求路径仍是它自己的 realpath。reader / zstd / fingerprint / identity /
                    import / discover（.meta.json）和 storage-sqlite 的 getRaw（readSourceSlice：必须是检查点里的 dev / ino；根目录下的文件另要求不短于已提交偏移，导入的文件要求大小 / mtime / ctime 完全一致）都走它；
                    通不过的文件按“已不存在”处理，从不读取
  liveness.ts       live 判断：Claude 看 ~/.claude/sessions/<pid>.json 和进程是否存在，Codex 看修改时间（.jsonl 5 分钟内；.zst 已结束）
```

### 3.3 `packages/adapter-claude-code`、`packages/adapter-codex`

两个适配器实现同一个接口（定义在 `packages/model/src/adapter.ts`）：

```ts
interface Adapter {
  readonly agent: 'claude-code' | 'codex';
  readonly version: number;                       // ADAPTER_VERSION，解析规则变化时加 1
  readonly holdsBack?: boolean;                   // 解析器在文件还可能增长时会扣住输出（Codex）
  matches(file: DiscoveredFile): boolean;
  createParser(ctx: ParseContext): Parser;        // 每个文件一个有状态的 parser
}

interface Parser {
  push(record: RawRecord): ObsEvent[];            // 读进一行，吐出零个或多个事件
  flush(final?: boolean): ObsEvent[];             // 读到文件末尾时调用；final：文件不会再长了（会话不是 live），把扣住的发出来
  safePoint(): RawRef;                            // 当前最早一个未结束的轮的起点，也就是 resume_offset
}
```

适配器内部结构（以 Claude Code 为例，M1 的实际布局）：

```
src/
  index.ts              导出 Adapter（ADAPTER_VERSION）
  parser.ts             Parser 主体：按 type / subtype 分发，维护 safePoint
  state.ts              ParserState（跨行状态）、RecordCtx
  user.ts               user 记录：提示词、tool_result、压缩摘要
  assistant.ts          assistant 记录：按 message.id 合并成 Step，tool_use → tool/call
  system.ts             attachment、system（turn_duration、compact_boundary…）、api-request*
  session.ts            会话元数据、标题记录
  content.ts            内容块转换
  rules.ts              忽略的记录类型、工具分类等规则表
  json.ts               JSON 取值小工具、canonicalJson
test/
  *.test.ts             用 fixtures/claude-code/* 做快照测试
```

Codex 适配器（M3 的实际布局）：

```
src/
  index.ts              导出 Adapter（ADAPTER_VERSION）
  parser.ts             CodexParser：session_meta / turn_context / response_item / event_msg / compacted 分发，维护 safePoint
  step-boundary.ts      按 response_id（或 token_count）切分 Step，输出项先缓存、usage 到达时发出：两种格式（token_usage_record / token_count）；挂起的 usage 记录；排队的工具输出
  compacted.ts          replacement_history、compaction_response_id 关联压缩调用的 usage
  items.ts              Responses API 条目 → 内容块（消息、推理、继承历史的 replayed 块）
  header.ts             request/header：base_instructions、工具定义、turn_context 参数，sha256 去重
  rules.ts              忽略的记录类型、工具名和分类、usage 换算、轮触发方式
  json.ts               JSON 取值小工具、canonicalJson
test/
  fixtures.test.ts      fixtures/codex/* 快照测试
  records.test.ts       每种记录格式的小用例（旧格式 token_count、孤立 usage、fork 历史……）
```

### 3.4 `packages/storage`（接口和契约测试）

```
src/
  storage.ts        Storage、IngestRepository、QueryRepository 接口（见 design.md 5.1）
  blob-store.ts     BlobStore 接口、BlobRef
  redactor.ts       Redactor 接口和直通实现 NoopRedactor
  batch.ts          IngestBatch：一批要写入的实体，加上文件检查点
  changes.ts        ChangeSet、Change
  retention.ts      RetentionPolicy、PruneReport、PrunedTree、DEFAULT_RETENTION_POLICY
  errors.ts         StorageError、SchemaMismatchError、DerivedResetBlockedError（自动重置派生层会丢会话时）、NotFoundError、SourceMissingError（reason：missing / archive_gap / no_archive）、InvalidArgumentError
contract/
  run-contract.ts   runStorageContract(makeStorage)：任何实现都调用这个函数注册同一套测试
  context.ts        ContractContext：每个用例拿到的新存储实例和 data/ 目录
  lifecycle.spec.ts migrate 幂等、三个仓储都在、重置派生层（resetDerived）后存档层不变且重新导入结果相同
                    （拒绝外来或更新的库需要手工构造数据库文件，按实现各自测试：sqlite.test.ts）
  ingest.spec.ts    幂等写入（含搜索结果）、truncateDerived、rebuild、superseded、missing、prune（按天数、按 agent、按大小、dry run）
  query.spec.ts     列表、全文检索（过滤、分页、截断后删除文档、短词）、resync、会话树、曲线、压缩详情、第 N 步的上下文
  blobs.spec.ts     去重、压缩、清理未引用的 blob
  data/             黄金 IngestBatch JSON（由 ingest 的测试从 fixtures 生成，见其中 README）
```

### 3.5 `packages/storage-sqlite`

```
src/
  index.ts              createSqliteStorage({ path, readOnly?, now? }) → Storage
  dialect.ts            node:sqlite 的 Kysely dialect（Driver、Connection，同步 API 包装成 Promise，语句缓存）
  connection.ts         打开数据库、设置 PRAGMA、检查 application_id、以 0600 权限创建文件
  migrations/
    index.ts            迁移 runner：版本检查 + 待办迁移 + schema_migrations 在一个 BEGIN IMMEDIATE 里
    0001_archive.ts     sources、files、blobs、raw_chunks、schema_migrations、app_state
    0002_derived.ts     会话链路相关的所有表和索引
    0003_search.ts      FTS5 虚拟表（SQLite 独有，用 sql`` 原样写）
    0004_ctime.ts       files.ctime_ms
    0005_context_items.ts  context_items 的 raw_* 列（截断时删除尾部产生的条目）+ ctx_dropped、ctx_raw 索引
    0006_tool_extra.ts     tool_calls 的 extra_preview / extra_blob_id / extra_bytes（ToolCall.extra：Codex 命令输出、文件 diff）
    0007_search_backfill.ts app_state 的 search_backfill：已有行的全文索引由 worker 分片补齐
    0008_blob_ref_indexes.ts 所有 blob 引用列的部分索引（删除 blob 时的外键检查不再全表扫描）
    0009_search_compact.ts   search_docs 改为 detail=none 重建、search_doc_sigs（正文 hash），重新补索引
    0010_search_bodies.ts    search_bodies（每个文档的 hash，正文不能从行得到时存正文；替换 search_doc_sigs），重新补索引
    0011_fk_indexes.ts       剩下几个外键列的部分索引（tool_calls.output_block_id、compactions.summary_block_id、context_items.block_id 等；删内容块时的外键检查不再全表扫描）
    0012_stub_status.ts      只改数据：旧版本写成 ended 的占位会话行（adapter_version 0、没有文件关联）改为 source_missing
    0013_source_origin.ts    sources.origin（root / import）：手动导入的文件挂在每个 agent 的导入来源下（design §5.4 第 8 步）
    0014_raw_bodies.ts       Claude Code 原始请求（design §4.4）：raw_body_dirs（index.jsonl 的检查点）、raw_bodies（每次调用一行：状态、算作发生的时间 age_at、文件的样子 files_sig、布局 layout、挂到步 / 压缩的链接、是不是生成摘要的调用）、
                             raw_body_parts（请求拆成的块 → blob）；steps.native_request_id 的索引
  raw-bodies.ts         上面三张表的读写：提交（upsert + 挂链接；expired / pruned 是终态）、linkRawBodies（压缩调用按 pairCompactBodies 分组，pickSummaryCall 定出生成摘要的那一次）/ unlinkRawBodies、expireRawBodies（按 age_at 自动过期，只清扫自己用过的 blob）、pruneRawBodies（随会话清理）、getRawBody / getCompactionRawCalls（含沿 thread 往回算的精确上下文）、用 joinRawRequest 还原整份请求
  schema.ts             Kysely 的数据库类型定义（表 → 列类型）
  ingest-repo.ts        IngestRepository 实现：commitBatch 在 BEGIN IMMEDIATE 事务里执行；raw_chunks 写入；
                        readRawArchive（从 0 连续覆盖时按存档本身的范围拼出原文）
  derived-reset.ts      store_id、derived_schema_version；版本落后时 resetDerived（一个事务清空派生层、重置检查点，design §5.4.6；
                        derivedResetLoss 非空时拒绝自动重置，DerivedResetBlockedError）
  derived-sql.ts        truncateDerived / rebuild 用的删除和统计重算（截断时：删除尾部记录产生的 context_items，
                        把被删除的压缩移出的条目恢复为在上下文中）
  query-repo.ts         QueryRepository 实现（含曲线、压缩详情、getContextAt、请求快照 diff、会话树、getRaw、lastChangeSeq）
  search.ts             search_docs 的写入（indexBlocks / indexToolCalls / indexEndedPending / indexPrompts（压缩提示词，design §4.4）/ deleteDocs / deletePromptDocs / optimizeIndex；按 DocContext 的账号值脱敏、hash 没变的不重写、批量 INSERT；remask 重新脱敏）、
                        分片补索引（backfill）、查询（trigram AND + 正文核对 / 对存的正文 LIKE、keyset 分页、片段）
  prune.ts              保留策略：按会话树清理、按大小从最旧的开始、回收 blob、incremental_vacuum、dry run 估计
  rows.ts               行 ↔ 实体映射
  blob-store.ts         BlobStore 实现：sha256、zstd、ON CONFLICT DO NOTHING
  codec.ts              hex / sha256 / zstd 编解码
test/
  contract.test.ts      runStorageContract(() => createSqliteStorage({ path: ':memory:' }))
  sqlite.test.ts        文件数据库上的契约测试、权限、PRAGMA、拒绝外来或更新的数据库（含更新的派生层版本）、从 v4 / v5 / v6 升级（v6 → 分片补索引、加 blob 引用索引）、
                        派生层版本落后时 migrate 重置（store_id 不变、读连接拒绝、游标 resync）、每个外键列都有索引、建索引时脱敏和重新脱敏
```

### 3.6 `packages/ingest`

```
src/
  coordinator.ts    跑在 worker 里的总控：收到 FileChanged → 读取 → 解析 → 组装 → 写入；
                    每次扫描把登记过的导入文件和根目录下发现的文件放在一起选出每个会话的代表文件（Codex 按线程归组；
                    Claude 只在有导入文件参与时），importPaths（手动导入）、settle（把补索引和重新脱敏做完，一次性任务用）
  file-task.ts      处理单个文件：取检查点、判断身份变化、从 resume_offset 读到末尾；
                    读到头时按会话当时是不是 live 决定 flush 是否 final；live 时已读入完整记录的 holdsBack 文件不记 mtime（notFinal），会话结束后的扫描补一次 final flush（design §5.4 第 3 步）；
                    fileOfCheckpoint：从登记的文件行还原 DiscoveredFile（根目录下的按路径分类，导入的按登记的字段）；
                    rebuildFromArchive：源文件已删除时从 raw_chunks 重建会话（design §5.4.6；重放写 adapter_version 0 直到最后一批，崩溃后下次启动重来）
  assembler.ts      ObsEvent → 实体：维护当前的 turn / step，分配 seq，配对 tool_call 和 tool_result
  context-model.ts  维护 context_items：每一步新增了哪些内容；遇到压缩时标记被移出的内容，epoch 加 1，
                    把保留的消息（按记录 uuid）解析成 keptRefs 和新 epoch 里的 kept 条目（规则见 design §3.1）
  stats.ts          会话统计的增量累加
  batcher.ts        按行数、字节数或时间切批（2000 行 / 8 MiB / 50 ms）
  blobs.ts          大块内容进 blob 的规则（> 2 KiB 存 blob、行里留 512 字符预览）和 PendingBlob 的组装
  raw-bodies.ts     ingestRawBodies：跟随 index.jsonl（检查点、重读、按时间等文件——满 10 分钟记为缺失；已放弃的只在目录 mtime 变了之后重新看，每趟一批；内容已清除的 body 重读索引时不读文件；按保留期限跳过）；restoreRawBodies（`rebuild --raw-bodies`）、拆块算 hash、分批提交（design §5.4 第 9 步）
  retention.ts      Maintenance：启动后分片补全文索引并重新脱敏（账号值变化时 kick 重新开始）、按 intervalHours 定时清理（都排进 coordinator 的写队列）
                    （adapter_version 落后时的逐个会话重建、启动时对 missing 文件的存档重建、首次导入进度都在 coordinator.ts / file-task.ts 里）
  worker.ts         worker_thread 入口：和主线程之间用带类型的消息通信；coalesceChanges 把 50 ms 内的 changes 合并成一条；
                    runIngestJob：一次扫描或一次导入（IngestJob），worker、线程内回退和 once.ts 共用
```

### 3.7 `packages/server`

```
src/
  app.ts            Hono 应用：所有路由、错误映射、Host 头检查（防 DNS rebinding）；POST /api/ingest/* 这几个会让 server 做事的
                    路由和它们的防护（只收带自定义头的同源 JSON POST，不发任何 CORS 头；design §6）
  serve.ts          startServer：迁移、只读连接、按导入模式拿写锁、起 ingest-host 和 ingest-control、只监听 127.0.0.1
  config.ts         读取 ~/.agent-observer/config.json（用 zod 校验），合并命令行参数
  storage.ts        根据配置创建存储实现（v1 只有 sqlite）
  ingest-host.ts    启动 ingest worker（或在主线程内运行；堆上限 384/32 MB），崩溃后带退避重启，转发 ChangeSet；
                    内存不足或连续两次崩在同一文件时隔离该文件（design.md §5.4）；一个 host 活到 server 退出，
                    start({ follow }) / stop() 可反复调用：follow 是实时模式，不 follow 时只做 job() 交给它的扫描 / 导入
  raw-bodies-status.ts 设置页和 doctor 用的 RawBodiesStatus：目录现状 + 库里的计数 + 要设置的那一行（agent-observer 自己从不设置）
  server-token.ts   导入令牌：serve 启动时在数据库目录下原子地写 server.token（随机 32 字节、0600，每次启动换新，正常退出时删除）；
                    POST /api/ingest/import 要求它（常数时间比较），CLI 转交导入时读它（design §6）
  ingest-control.ts IngestControl：导入模式（live / manual）、运行中切换、被要求的扫描 / 导入（一次一个）；
                    manual 下每个任务拿写锁 → 开写入方 → 做完并 settle → 关 → 放锁（design §5.4 第 8 步）
  ingest-worker.ts  worker_thread 入口（构建为 dist/ingest-worker.mjs）
  writer-lock.ts    单写者锁文件（见 §4）
  once.ts           ingest --once、import（写锁被运行中的 serve 占着时转给它）、rebuild、prune [--dry-run]
  doctor.ts         doctor 检查（含无法从存档重建的会话、清理提醒、保留策略的 dry run）
  sse.ts            EventHub：收到通知后读 change_log、按会话折叠成 change 事件、Last-Event-ID 补发、resync、心跳、进度
  cleanup.ts        Claude 清理提醒：只读 settings.json 的 cleanupPeriodDays，算出即将 / 已经失去源文件的会话
  privacy.ts        输出前去掉账号字段（规则在 model 的 privacy.ts）
  account-sources.ts 账号来源（AccountSource）：config 的 privacy.extraValues，以及 ~/.claude.json 的 oauthAccount（mtime 变了才重读；刻意不读 ~/.codex/auth.json）；
                    并入内存中的掩码集合（每个轮询周期刷新）
  static.ts         生产模式下托管 web 的构建产物
```


### 3.8 `apps/web`

```
src/
  main.tsx
  api/              fetch 封装 + TanStack Query hooks（含 useSearch、useCleanup）；live.ts：useEventStream
                    （SSE 的 change 让对应查询失效，resync 全部失效，断开时退回 5 秒轮询）
  router.ts         #/、#/search?q=、#/session/<id>?turn=&step=&call=（跳转目标）
  pages/
    SessionList.tsx 会话列表、过滤
    SearchPage.tsx  全文检索结果（按会话分组、跳到步）
    SessionView.tsx 会话视图（三块布局）、被清理会话的说明
  App.tsx           顶栏：搜索框、导入控制、导入进度、清理提醒横幅
  components/       （平铺的文件，不分子目录）
    ContextCurve.tsx  上下文曲线：SVG 折线、压缩处的陡降标记、悬停十字线和提示、点击 / 刷选跳到该步、表格视图
    curve-geometry.ts 曲线的纯几何计算（有单元测试）
    Ledger.tsx  ledger-rows.ts  记录列表：Turn、Step、ToolCall、Compaction、HeaderChange 行（虚拟滚动）；
                      被选中压缩遮蔽的步淡化显示；跳转时滚动到目标行；live 会话顶上的“跟随最新”开关
    RawBody.tsx       Claude Code 原始请求（design §4.4、§7）：步的“原始请求 / 原始响应”、精确上下文一行、压缩调用（提示词和原始摘要）、设置页 #/raw-bodies
    IngestControls.tsx 顶栏的导入控制：实时状态（● live / ○ polling / 手动）、实时 / 手动开关、立即扫描按钮（进度、结果）；
                      IngestNotice：顶栏下面可关闭的横幅，完整显示请求被拒绝或任务失败的原因
    follow.ts         “跟随最新”：localStorage 偏好（try/catch，存储不可用时默认打开）、手动向上滚动时关掉的判断
    Inspector.tsx     详情面板：内容、usage、请求快照、"第 N 步的上下文"、原始 JSON
    ContextView.tsx   上下文条目列表、压缩详情的四个标签页（触发 / 被压掉的内容 / 摘要 / 前后对比）、HeaderDiff
    line-diff.ts      系统提示词的行 diff（纯函数，有单元测试）
    blocks.tsx        内容块、全文、原始 JSON 视图
    common.tsx  format.ts  徽章、"未记录"标记、token 和耗时格式化
  state/            选中项、会话页当前标签（所有跳转都切回 Ledger）、展开状态、跳转目标、遮蔽淡化（Zustand）；跟随最新的开关是 Ledger 的本地状态 + localStorage
```

### 3.9 `apps/cli`

```
src/
  cli.ts            run(argv, io)：参数解析和各命令（测试在进程里调用）；main.ts 是可执行文件的包装
  main.ts           agent-observer [serve] [--port 3090] [--db <path>] [--no-open] [--manual]
                                                     --manual：手动模式，不监视、空闲时不持有写锁（--no-ingest 是它的旧名字）
                    agent-observer ingest --once     只导入不起服务（也是手动模式下从另一个终端触发扫描的办法）
                    agent-observer import <路径>... [--agent claude-code|codex]
                                                     导入任意位置的 .jsonl / .jsonl.zst（目录会向下找）；serve 占着写锁时转给它
                    agent-observer rebuild [<session>] [--reset-derived]（强制重置派生层，先报告会丢掉的会话数）
                    agent-observer rebuild --raw-bodies（把过期或文件当时不在的原始请求，从目录里还在的文件重新读入；design §5.6）
                    agent-observer prune [--dry-run]  按保留策略清理（真正执行时拿写锁）
                    agent-observer doctor            检查根目录、数据库、Node 版本、清理期限
```

## 4. 运行时模型

```
┌──────────────────────── Node 进程 ────────────────────────┐
│                                                           │
│  主线程                                                    │
│  ├─ Hono HTTP server ──── QueryRepository（只读连接）       │
│  ├─ SSE hub  ◀──────────────────────┐                      │
│  └─ ingest-host ── postMessage ──┐  │ ChangeSet            │
│                                  ▼  │                      │
│  ingest worker_thread                                      │
│  ├─ watcher（fs.watch + stat 轮询）                         │
│  ├─ coordinator → file-task → reader → parser → assembler   │
│  └─ IngestRepository（唯一的写连接）                         │
│                                                           │
└───────────────────────────────────────────────────────────┘
          │ 读                                │ 读写
          ▼                                   ▼
   ~/.claude、~/.codex                 ~/.agent-observer/observer.db
```

- **导入模式**（design.md §5.4 第 8 步）：上图是 `live` 模式。`manual` 模式下没有常驻的 worker，也不持有写锁；被要求扫描或导入时（`POST /api/ingest/scan`、`/api/ingest/import`）由 `ingest-control` 拿写锁、起同一个 worker（只是不发 `start`，所以不监视、不轮询、不做后台任务）、发一条 `job`、等它做完并把补索引做完、停掉 worker、放锁。`POST /api/ingest/mode` 在两种模式间切换（不持久化）。
- **单写者**：只有 worker 写数据库，不会出现锁竞争；WAL 让主线程的读不被写阻塞。进程之间也只允许一个写者：`serve`（`live` 模式下一直持有；`manual` 模式下只在任务进行时）、`ingest --once`、`import`、`rebuild` 启动时在数据库旁边创建 `<db>.writer.lock`（内容是 pid，权限 0600），退出时删除。创建方式是先把 pid 写进一个唯一的临时文件，再 `link` 到锁文件名（已存在则失败），所以锁文件从不为空。锁已存在且对应进程还活着时，第二个写者拒绝启动并提示"another agent-observer process (pid N) is writing to <db>"。进程已不存在的旧锁只能由持有第二把短暂的互斥锁 `<db>.writer.lock.takeover`（同样用 link 创建）的进程删除，它在持有期间重新读取一次锁的内容，所以期间别人新建的活锁不会被误删；删掉后所有竞争者重新 link，只有一个成功。为空或读不懂的锁在 5 秒内视为被持有；内容是本进程 pid、但不是本进程拿到的锁（崩溃后 pid 被复用，例如容器里的 PID 1）视为旧锁；拒绝时的提示里带锁文件路径；崩溃留下的 takeover 文件超过 5 秒后被清掉。`serve --manual`（旧名 `--no-ingest`）即手动模式：启动时只为建表 / 迁移短暂拿一下锁，迁移完立即释放；锁被别的写者持有时跳过迁移（那个写者已经迁移过），schema 过旧时由只读检查拒绝启动；之后每次被要求扫描或导入时再拿锁，做完就放。ingest-host 的崩溃重启定时器属于它所在的那次 `start()`：`stop()` 和下一次 `start()` 都会取消它（另有代数检查），手动模式的一次性写入方崩溃后不重启——否则崩溃后切换模式会出现两个写入方，或一个没有锁的写入方。
- **worker 崩溃**：ingest-host 自动重启它，退避从 1 秒起每次翻倍、最多 30 秒；worker 正常运行满 60 秒后退避清零。因为检查点和数据在同一个事务里，重启后从上一个检查点继续。
- **线程内回退**：找不到构建好的 worker 入口（`dist/ingest-worker.mjs`，例如直接从 TypeScript 源码运行测试）时，coordinator 在主线程里运行，行为相同。
- **主线程和 worker 之间的消息**（带类型，定义在 `packages/ingest/src/worker.ts`）：
  - 主线程 → worker：`start`（实时模式：首次扫描后监视和轮询；手动模式下不发）、`scan`、`job(id, IngestJob)`（一次扫描或一次导入，`settle` 时做完补索引再回答）、`rebuild(sessionId)`、`prune(id, policy)`、`stop`、`private-values(values)`（server 的账号值，用来在建索引时脱敏；收到 `ready` 后先于 `start` 发送，worker 重启后重发，值变化时再发；只在 worker 内存里，从不落盘，见 design.md §5.3）
  - worker → 主线程：`ready`、`changes(ChangeSet，50 ms 合并、changes 为空)`、`progress`、`backfill(indexed, done)`、`pruned(id?, report | error)`、`job-done(id, result | error)`（先把这次任务的 changes 发完）、`error`、`stopped`

## 5. 关键流程

**启动**
1. CLI 读取配置，打开数据库并执行迁移。
2. server 起 HTTP 服务，打开浏览器。
3. worker 启动：
   1. 扫描根目录。
   2. 对比 `files` 表，把新增、变化、消失的文件排进队列。
   3. 把 `adapter_version` 落后的会话排进重建队列。
   4. 按最近修改时间倒序处理，让最近的会话最先能看。
4. 首次导入时，界面显示进度条，已经导入完的会话可以先看。

**实时跟随**：文件追加 → watcher 发事件（防抖 100 ms）→ file-task 从 `resume_offset` 读到末尾 → 解析、组装 → `commitBatch` → ChangeSet → ingest-host 通知 SSE hub → hub 读 change_log、推 `change` 事件 → 前端让这个会话的查询失效、重新请求并追加新行（实测追加到事件约 0.2–0.3 秒）。

**打开一个会话**：先请求 `tree`、`turns` 和 `curve`（都只是行数据，不碰 blob）→ 记录列表虚拟滚动，滚到哪一轮才请求那一轮的 `turns/:id` → 点开某一项时，详情面板按需请求 `blobs/:ref` 和 `raw`。

## 6. 配置

`~/.agent-observer/config.json`，所有字段都可选：

```json
{
  "port": 3090,
  "storage": { "kind": "sqlite", "path": "~/.agent-observer/observer.db" },
  "sources": {
    "claude-code": { "enabled": true, "roots": ["~/.claude/projects"], "rawBodiesDir": "~/.agent-observer/raw-bodies" },
    "codex": { "enabled": true, "roots": ["~/.codex/sessions", "~/.codex/archived_sessions"] }
  },
  "retention": {
    "pruneAfterDays": 180,
    "agents": { "codex": { "pruneAfterDays": 90 } },
    "maxDbBytes": 2147483648,
    "auto": false,
    "intervalHours": 6,
    "rawBodies": { "maxAgeDays": 30 }
  },
  "ingest": { "pollIntervalMs": 3000, "mode": "live" },
  "privacy": { "extraValues": [], "claudeJsonPath": "~/.claude.json" }
}
```

`privacy.extraValues`：额外要在所有 API 输出里替换的账号值（例如在提示词里写过的邮箱），只在 server 内存里用，不入库、不经 API 返回，`doctor` 只显示条数（design.md §6）。Codex 的登录邮箱不会被自动识别，需要时写在这里。

`privacy.claudeJsonPath`：Claude 账号来源读取的文件，默认 `~/.claude.json`；只取 `oauthAccount` 的邮箱、账号 uuid 和组织 uuid，只在内存里用。`~/.codex/auth.json` 存的是 token，任何代码都不读它。

`ingest.mode`：`live`（默认，`serve` 监视根目录并持有写锁）或 `manual`（不监视、空闲时不持有写锁，点页面上的“立即扫描”或在另一个终端运行 `ingest --once` 时才导入；design.md §5.4 第 8 步）。`serve --manual` 覆盖配置；页面上的开关和 `POST /api/ingest/mode` 只改这次运行，不写回配置。`manual` 下不做定时清理（`retention.auto`）。

`sources.claude-code.rawBodiesDir`：Claude Code 原始请求的目录（design.md §4.4），默认 `~/.agent-observer/raw-bodies`；目录不存在时不起作用。agent-observer 只读这个目录：不设置让 Claude Code 往里写的环境变量（`doctor` 和设置页告诉你那一行），也从不删除里面的文件。`retention.rawBodies.maxAgeDays`：原始请求的内容在数据库里保留的天数，默认 30，`0` = 永久保留。到期自动清除（每次扫描结束时，由 Coordinator 调 `IngestRepository.expireRawBodies`），和 `retention.auto` 无关。

`retention`：保留策略（design.md §5.6）。`agents` 按 agent 覆盖天数；`maxDbBytes` 至少 16 MiB；`auto` 默认 false，`true` 时 `serve` 每 `intervalHours` 在写队列里清理一次（否则只能手动 `prune`，界面和 doctor 会提示可释放的空间）；`intervalHours` 为 0.25–720。未知字段报错。

以后加远端时，配置写成 `"storage": { "kind": "postgres", "url": "postgres://…", "redact": true }`。

## 7. 错误处理原则

- **单行解析失败**：跳过这一行，记到 `files.last_error`，继续往下读。适配器绝不因为一行坏数据而中断整个文件。
- **不认识的记录类型**：输出 `unknown` 事件，原样保留，界面上显示为灰色的"未识别记录"。
- **单个文件处理失败**：这个文件标为 `error`，其他文件照常处理；下次文件变化时重试。
- **数据库不是 agent-observer 建的，或者 schema 版本比程序新**：拒绝打开并给出明确提示，不做任何修改。

**全文索引的代价**（本机真实数据：Claude + Codex 489 个文件，一次性导入 `ingest --once`，同一台机器）：

| | 导入耗时（墙钟 / CPU） | 数据库大小 |
|---|---|---|
| M3（无全文索引） | 24.1 s / 27.1 s | 363.6 MB |
| M4 首版（每行一条 INSERT OR REPLACE、带位置的索引） | — / 38.2 s | 549.9 MB |
| M4 第一轮修复（detail=none、按 hash 跳过、批量写、pending 调用不建文档） | 30.1 s / 33.8 s | 415.6 MB |
| M4（另存不能从行得到的正文 `search_bodies`；会话结束时仍 pending 的调用也建文档） | 30.5 s / 31.5 s | 442.1 MB |
| M5（建索引时脱敏、外键列补索引 0011；490 个文件，数据比上一行多约 1%） | 31.9 s / 34.5 s | 461.2 MB |

只看 Codex（466 个文件）：M3 21.0 s、283.5 MB；M4 27.4 s、347.8 MB。`search_bodies` 约 23 MB（6.6 万个文档里 4.7 千个存了正文）。剩下的成本基本都是 FTS5 的 trigram 分词和写段（`search_docs_data` 约 48 MB，补全部索引约 5.6 s），和每个文档的长度上限（4 Ki 与 16 Ki 字符几乎一样）、合并参数关系不大。

**live 的 Codex 文件的代价**：`holdsBack` 的适配器在会话还 live 时读入了完整记录的文件，检查点里不记 mtime（design §5.4 第 3 步），所以空闲的扫描不能靠 stat 跳过它，而是比一次 head hash 和尾部指纹：每个 live 的 Codex 文件每次扫描约 0.3–1.7 ms，和文件大小无关（只读开头 4 KiB 和已提交末尾的一小段）。只有 live 的会话有这种文件（一般是个位数）；会话结束后的那次扫描做完收尾、记下 stat，就恢复成按 stat 跳过。

**超时之后才启动的 server 的一次性代价**（design §5.4 第 3 步“没有缓存”的那条路；合成数据：把一个真实 rollout 重复拼接，单次扫描，同一台机器）：这样的文件各被空读一遍，只有这一次，之后的扫描按 stat 跳过（1–2 ms）。一个 600 MB 的文件什么都没扣住时约 4.6 s，扣住了东西、要从 `resume_offset` 重新导入时约 9.5 s（空读一遍加重读一遍）；50 个 1.8 MB 的文件什么都没扣住时约 0.5 s。

收尾只更新已有步时，即使五类行数相等，也从 `resume_offset` 重放尾段，以恢复 usage、结束时间和统计。文件消失时，进程保留待提交批次直至写入成功；已清理的会话跳过收尾。

空读时行不会累积：每读一块（1 MiB）就把行取出来计数然后丢弃，比对只留每种行的计数和最大 seq，从 `resume_offset` 重新导入之前的空读也一样。下表是这次扫描的峰值，老生代为 `old_space` 加 `large_object_space`，堆上限 384 MB（和 worker 相同）；“改动前”的 600 MB 在这个上限下内存耗尽，表里那一格是放宽上限后测的：

| 文件大小 | 改动前峰值 RSS / 老生代 | 现在峰值 RSS / 老生代 |
|---|---|---|
| 150 MB | 389 MB / 136 MB | 214 MB / 22 MB |
| 300 MB | 576 MB / 298 MB | 263 MB / 32 MB |
| 600 MB（什么都没扣住） | 内存耗尽（放宽上限：869 MB / 599 MB） | 317 MB / 51 MB |
| 600 MB（扣住了东西） | 内存耗尽（放宽上限：1117 MB / 821 MB） | 321 MB / 51 MB |

剩下随文件增长的部分不是行，而是回放本身的状态，主要是上下文模型：当前压缩周期里每个内容块一条很小的记录（这份合成数据里没有压缩，约 13 万条，这是最坏的形状；压缩之后清空）。第一次读同一个文件时也持有同样的状态，所以空读不会比第一次读入需要更多的堆。

**原始请求目录里“已放弃”的 body 的代价**（索引里有、文件一直没来的那些；合成数据：一个索引 20,000 行、文件都不在的目录）：改动前每趟扫描都把它们列一遍、对照一次目录：约 30 ms；每条都有一个读不出来的文件时（要逐个 lstat）约 250 ms。改成“目录的 mtime 变了才重新看、每趟最多 2,000 条”之后：空闲时每趟约 2 ms（两种情况都是）；目录变化后十趟各约 7 ms / 43 ms，然后回到 2 ms。代价是：排在最后一批的 body，它的文件出现后要到第十趟才被读到（实时模式默认 3 秒轮询一次，即最多约 30 秒；放弃的 body 不到 2,000 条时就是下一趟）。

**建索引时脱敏的代价**（同一份数据）：导入时每个文档多做一次 `redactValues`，导入耗时在噪声范围内（上表 M5 一行；新增的 1.3 s 主要是多出来的数据）；因脱敏而存正文的文档从 42 个变为 98 个，`search_bodies` 只多了约 0.3 MB；0011 的外键索引约 9.2 MB（其中 `context_items_block_id` 8.8 MB）。重新脱敏（账号值集合变大；实测加一个在 3155 个文档里出现的值）：8 片、共 0.65 s，最长一片 214 ms，改写 3155 个文档；集合不变时每次启动只算一次 hash（约 60 ms），之后为 0。隐私扫描（`~/.claude.json` 的账号值只在内存里）：被截断的账号值剩余 0 个，FTS 里能按 trigram 找到账号值的文档 0 个。

**重建（`agent-observer rebuild`，全部 490 个会话）**：

| | 墙钟 | user / sys |
|---|---|---|
| M4（逐个会话删行；删 `content_blocks` 时外键检查全表扫描没有索引的 `context_items.block_id`、`tool_calls.output_block_id`、`compactions.summary_block_id`） | 1318 s | 510 s / 802 s |
| 0011 补外键索引（仍逐个会话删行再导入） | 68.4 s | 62.8 s / 8.1 s |
| 全量重建走派生层重置（一个事务清空派生表、重置检查点，再一次扫描导入） | 31.3 s | 28.9 s / 3.4 s |

全量重建只在什么都不会丢时走重置：先扫描，每个文件都属于启用的来源、在配置的根目录下，源已不在的都是存档完整的 Claude 文件（否则仍逐个会话重建，无法重新导入的会话保留，design §5.4 第 6 步）。单独重置派生层在这份 461 MB 的副本上约 1.3 s，之后重新导入 32.6 s。`learnPrivate`（在原始字节里找账号键名）先用 7 个带引号的前缀预筛，命中才查 18 个键名：全量导入里这一步的 CPU 从约 9.6 s 降到约 3.0 s（CPU profile）。外键索引由测试保证：每个外键列都必须是某个索引的第一列。

## 8. 测试策略

| 层 | 测试方式 |
|---|---|
| adapter | 用 fixture 做快照测试：输入一个脱敏后的会话，断言输出的 ObsEvent 序列。另有针对每种记录类型的小用例；`raw-body.test.ts`：原始请求的索引行和请求体（拆块、`cache_control` 拿出再放回、thread、`metadata.user_id` 里的账号值、任意形状都不抛错）；`packages/model/test/raw-request.test.ts`：`parseJsonExact`（数字保留原文，过隐私过滤也不变）、`joinRawRequest` / `restoreCacheMarks`（布局、标记放回原位）、响应的文本和 content、`pickSummaryCall`（按行比对，Claude Code 包装过的摘要也认得出）；`raw-body.test.ts` 另有“请求原样还原”的属性测试：一组手写形状（system 是字符串、空数组、没有 messages、只有 user_id 的 metadata、超过 2^53 的整数、工具输入里叫 cache_control 的键…）加 400 个生成的请求；Codex：同一个解析器先按 live flush（不发）、再按 final flush，发出的和只见过完整文件的解析器一样 |
| source | 在临时目录里模拟追加、半行写入、改写、迁移成 `.zst`、文件删除；手动导入（`import.test.ts`）：只收 `.jsonl` / `.jsonl.zst` 普通文件、目录里的符号链接不跟、名字像会话文件却指向别处的链接被拒绝、文件数和深度上限；按内容识别 Codex / Claude 主会话 / 子 agent，认不出来时的固定原因；`open.test.ts`：每个读取函数对符号链接、FIFO、目录、不存在的路径都拒绝且不挂起，`exact` 下父目录被换成链接也拒绝，`readSourceSlice` 只读检查点记录的那个 inode；`raw-bodies.test.ts`：body 文件只按纯文件名读（路径、链接、目录、超大文件都拒绝），目录统计不改动任何东西；`raw-bodies.test.ts` 另测文件名的种类（request / response 不能互换）、`rawBodyFileSig`、`listRawBodyDir` |
| ingest | 用内存 SQLite 跑端到端：导入 fixture → 断言实体树；分多次追加后的结果必须和一次性导入完全一致（幂等性）；`raw-bodies.test.ts`：`ingestRawBodies` 对内存仓储——每次调用提交一次、块和响应都有 blob、检查点、半行留到下次、文件迟迟不来时有限次重试后记为缺失、超过期限的不读文件、没有目录或索引时不起作用；`raw-bodies.test.ts` 另测：按时间等文件（一秒内看 50 次不放弃、满 10 分钟放弃一次、文件之后出现再读、半截文件只多读一次）、没有时间戳 / 时间戳在未来的行、Coordinator 每次扫描结束都让存储做过期并在清掉东西时记一行；另：已放弃的 body 只在目录变化后重看、每趟一批（多于一批时的行为）、原地改写由 `restoreRawBodies` 找回、同样的输入和时钟结果相同、内容已清除的 body 重读索引时不读文件 |
| storage | 契约测试，任何实现都跑同一套；`raw-bodies.spec.ts`：原始请求的提交和检查点、先后两种顺序的链接、块的共享、rebuild 后重新挂上、按期限过期并清扫 blob、压缩提示词可搜索（只在挂着压缩时；请求的其余部分搜不到；账号值照样脱敏）；`raw-bodies.spec.ts` 另测：`expireRawBodies`（只清到期 body 的内容和它们独占的 blob，会话数据不变，dry run 计数，0 = 不清，终态不回来）、按布局还原（没有块、字符串 system、大整数）、等待 / 缺失列表、压缩调用的时间配对和两次调用的压缩、会话被清理时 body 一起清理；`storage.test.ts`：`pairCompactBodies`；另：重读索引后 blob 库里没有无人引用的 blob（`sweepUnreferenced()` 为 0）、`restore` 提交能找回 `expired` 而不能找回 `pruned`、等待 / 放弃列表按行号分页、`rawBodyStatuses`、被清理的会话重新导入后步上显示 `pruned`；`reopenUnfinalized`（每个库一次，只动停在一轮中间的文件的 mtime） |
| server | 用 Hono 的 `app.request()` 直接测路由，不起真实端口；SSE、ingest worker 宿主、账号来源用临时目录和 fixture 起真实的 server；`manual-ingest.test.ts`（design §5.4 第 8 步）：手动模式空闲时不持有写锁、扫描结果和 `ingest --once` 的派生数据逐项相同、写锁被占时 409、一次一个任务；运行中切换模式（放锁 / 拿锁 / 409）；三个 POST 路由的每一条防护（跨源 `Origin`、`Sec-Fetch-Site`、缺自定义头、错误的 content-type、错误的 `Host`、GET 等其他方法、预检没有 CORS 头、body 校验）；导入根目录之外的文件后扫描不标 missing、路径删除后 `source_missing` 且数据保留、重复导入幂等、Codex / Claude 的副本身份（含在导入副本和根目录副本之间来回转移不重复计数、存档跟着检查点）、压缩的 Claude transcript、CLI 路径转给运行中的 server、响应不含文件内容且路径脱敏；同一文件还覆盖修复轮的内容：导入令牌（0600、每次启动换新、退出删除、没有令牌时在看任何路径之前 401）；`/api/raw` 只给已导入的整行记录；导入的路径被换成符号链接 / FIFO / 目录 / 父目录链接 / 另一个普通文件（复制或硬链接）时从不读取、会话变 `source_missing`、数据保留；同一路径换成另一个会话；重复导入不登记；Claude 副本按长度选；任务状态里的导入报告有上限；请求体边收边限（原始 socket 发分块体）；`host.test.ts` 用假 worker 测崩溃重启定时器被 `stop()` / `start()` 取消；`raw-bodies.test.ts`（design §4.4）：fixture `claude-code/raw-bodies` 全部 6 次调用挂到步和压缩上、还原的请求等于文件、先 body 后 transcript / 索引逐行追加（含半行）/ 重复读结果相同、rebuild 和派生层重置之后还在（目录被清理后也是）、各种容错（坏行、未知字段和 query_source、文件迟到 / 不来、带路径或是链接的文件名、索引从头重写、没有索引行的文件）、目录从不被改动、保留期限（dry run 计数、过期后压缩提示词还在、过期的不再导入）、每个新路由只有 GET 且经过脱敏；`raw-bodies.test.ts` 另测：到期自动清除（任意一次扫描，`retention.auto` 关着）、`maxAgeDays: 0`、`prune --dry-run` 报告 blob 数、文件晚到 / 之后才出现、两次调用的压缩和 `?call=`、各种形状的请求经 HTTP 原样还原、目录删掉后 doctor 仍报告已存的 body；另：清理会话或过期之后重读索引 blob 数不变（两个复现）、`rebuild --raw-bodies`（找回、仍超期、文件不在、pruned 不找回）、两次调用的压缩在各种到达顺序下结果和一次读完相同、`ingest --once` 那一行的写法；`final-step.test.ts`（design §5.4 第 3 步）：Codex 文件在未答复的工具调用处结束——live 时读入后超时（同一进程 / 重启之后）、`.jsonl` 换成 `.zst`、收尾之后又继续写（分块、CRLF）、live 时文件消失、旧版本留下的库的一次性修复（含已压缩的），每种情况的结果都等于重新导入一次；空读（比对和重启后的回放）按块取行，任何时刻还能访问到的行不超过全部的四分之一（用 `WeakRef` 和强制 GC 检查）；两个 rollout 上一组截断点；Claude Code 在各种“可能有东西没写完”的位置截断，live → ended 不重读文件且结果相同；`idempotency.test.ts` 增加以未答复的调用结尾的 rollout |
| cli | `apps/cli/test/cli.test.ts`：在进程里调用 `run(argv, io)`（`src/cli.ts`；`main.ts` 只是可执行文件的包装），临时 home 里放 fixture 的副本，跑 `ingest --once`（再跑一次不变）、`rebuild`（全部 / 单个会话，行数不变）、`prune --dry-run`（有可清理的会话、数据库字节不变）、`doctor`、用法错误的退出码；`cli-rebuild.test.ts`：活动状态的 Codex 源文件被删、Codex 来源被停用时全量重建都不丢数据，`rebuild --reset-derived` 先报告再重置，`ingest --once` 之后旧文档已重新脱敏；`cli-import.test.ts`：`import`（相对路径、摘要和跳过原因、`--agent`、用法错误、转给占着写锁的 serve、没有 server 应答时说明谁占着锁）、`ingest.mode` 配置，以及转交时读不到令牌 / 令牌不对的报错；`rebuild --raw-bodies`（没有目录时的提示、用法错误、找回一条原地放回的文件）和 `ingest --once` 输出里原始请求的去向 |
| web | 纯函数单元测试（曲线几何、跳转、行 diff、跟随最新的偏好和滚动判断）；组件测试用 happy-dom（`apps/web` 的 devDependency，精确版本）：`*.dom.test.tsx` 用文件头的 `// @vitest-environment happy-dom` 切换环境，`src/testing/` 提供渲染（新的 QueryClient）和按路径应答的 `fetch` 桩、带类型的 API 数据。覆盖上下文曲线（折线、压缩标记、窗口线、窗口未知时不画）、压缩详情（四个标签页的内容、占上下文窗口的比例，窗口未知时为“–”）、检索页（按会话分组、跳转链接、按游标翻页、空查询不发请求）；`IngestControls.dom.test.tsx`：立即扫描按钮（请求带自定义头、进行中禁用并显示进度、结束后显示结果、409 时显示原因）、实时 / 手动开关（当前模式、切换请求、悬停提示写明不保存、被拒绝时模式不变）、任务结束时刷新数据；`RawBody.dom.test.tsx`：步的原始请求（按块、按需加载、整份 JSON）、三种“没有”的原因、精确上下文一行、设置页；`CompactionDetail.dom.test.tsx` 增加压缩提示词和原始摘要；`jump.test.ts` 增加压缩提示词命中的链接（`?compaction=`）；`RawBody.dom.test.tsx` 另测：从未捕获时什么都不显示也不发请求、有捕获但这一步没有时只有折叠的一行、近似部分的标注、自动清除的说明；`CompactionDetail.dom.test.tsx`：两次调用、内容已过期的调用显示原因、从搜索命中打开时停在“摘要” |
| 浏览器冒烟（可选） | `pnpm build && pnpm smoke:browser`（`scripts/smoke-browser.ts`），不在默认的 `pnpm test` 里：临时 home 里放 fixture 副本，在空闲端口（从不用 3090）起 `agent-observer serve`，headless 运行本机的浏览器：设了 `$CHROME` 就只用它；否则优先用单独安装的包（PATH 里的 chrome-headless-shell、/Applications 里的 Chrome for Testing、puppeteer / playwright 缓存里的这两种；不自动下载），每个先确认能启动、DevTools 端点能应答（旧缓存的包在新系统上可能崩溃），不行就跳过并打印一行原因；都没有时才用平时用的 Chrome / Chromium，并打印一行提示：它会更新真实 HOME 下的 Crashpad 文件（`~/Library/Application Support/Google/Chrome/Crashpad/` 的 `settings.dat` 等，只是崩溃上报的元数据；`--disable-crash-reporter` 挡不住）。浏览器用真实的环境变量启动（在临时 HOME 下 Chrome 157 的 `Page.navigate` 永不应答），`--user-data-dir` 仍是临时目录，所以不碰用户的 profile；每条 DevTools 命令 15 s 不应答就报错退出。通过 DevTools 协议（Node 自带的 WebSocket）打开会话列表、一个会话（曲线和记录列表）、它的压缩详情（四个标签页、前后对比）、检索并点开一条命中。选 CDP 脚本而不是 Playwright：不用下载浏览器、不加依赖，检查项一样；结束时停掉 server 和 Chrome、删掉临时目录；最后点一次“立即扫描”，等按钮恢复并显示结果；再打开带原始请求的那个 fixture 会话的一步，看“原始请求”和它的整份 JSON，最后打开设置页 |

**fixture**：`scripts/collect-fixtures.ts` 从本机会话中挑样本，用脱敏规则处理：文本内容替换为等长占位符；邮箱、主机名、git 远端、用户目录和 Claude 项目目录用编号的规范占位符；agent 定义的结构保留字段名和数字，用户内容（文件内容、自定义工具参数、工具打印的 JSON）连字段名和数字一起打乱；结构和 ID 的关联关系保持不变，然后放进 `fixtures/claude-code/`、`fixtures/codex/`。每个 fixture 配一份 `README` 说明它覆盖了什么场景（压缩、子 agent、hook、加密推理……）。
