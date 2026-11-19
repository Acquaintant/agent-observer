# agent-observer 项目总览

本文是进入代码之前的导读：项目做什么、仓库怎么组织、数据怎么流动。细节以下面三份文档为准：

- [设计文档](design.md)：需求决策、数据模型、两个 agent 的记录映射、存储、导入、接口和界面
- [技术架构](architecture.md)：每个包里每个文件的职责、运行时模型、测试策略
- [建表语句](schema.sql)

## 1. 项目是什么

agent-observer 在本机观察 **Claude Code** 和 **Codex** 的运行过程：每一轮、每一步、每次工具调用、子 agent，以及上下文压缩前后发生了什么。

- **数据来源**：只读两个 agent 自己写在本地的会话记录。
  - Claude Code：`~/.claude/projects/**/*.jsonl`（含子 agent 记录）
  - Codex：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`、`~/.codex/archived_sessions/`
  - 可选：Claude Code 的原始请求和响应（`OTEL_LOG_RAW_API_BODIES` 写出的目录，默认 `~/.agent-observer/raw-bodies`）
- **存储**：增量导入到本机 SQLite（默认 `~/.agent-observer/observer.db`，权限 600）。
- **展示**：只监听 `127.0.0.1`（默认端口 3090）的网页。数据不离开本机，也不修改 Claude Code 或 Codex 的任何配置。

主要功能：会话列表（按工作目录分组，子 agent 挂在父会话下）、会话链路（轮 → 步 → 工具调用 → 内容块）、上下文曲线、压缩详情、实时更新（约 0.2 秒）、实时 / 手动两种导入模式、全文搜索（支持中文和两个字的搜索词）、Claude Code 清理期限提醒、原始请求查看。

## 2. 技术栈

| 领域 | 选型 |
|---|---|
| 运行时 | Node ≥ 24（使用内置的 `node:sqlite`、`zlib` 的 zstd、`fs.watch`，后端尽量零原生依赖） |
| 语言 | TypeScript（strict），ESM |
| 包管理 | pnpm 11 workspace |
| 构建 | tsdown（库和 CLI）、Vite（前端） |
| 数据库访问 | Kysely + 自写的 `node:sqlite` dialect；全文索引用 FTS5 trigram |
| HTTP | Hono（`@hono/node-server`），SSE 推送 |
| 校验 | zod（API 参数和配置文件；transcript 由适配器手写容错解析） |
| 前端 | React 19、TanStack Query、TanStack Virtual、Tailwind、Zustand；曲线用 SVG 自绘 |
| 测试 | vitest（单元、契约、fixture 快照、happy-dom 组件测试），可选的无头浏览器冒烟测试 |
| 代码规范 | Biome（lint 和 format） |

## 3. 顶层目录

```
agent-observer/
├── apps/
│   ├── cli/                 agent-observer 命令
│   └── web/                 网页（Vite + React）
├── packages/
│   ├── model/               统一数据模型（纯类型和少量纯函数）
│   ├── source/              会话文件的发现、读取、监听
│   ├── adapter-claude-code/ Claude Code 记录 → 统一事件
│   ├── adapter-codex/       Codex 记录 → 统一事件
│   ├── ingest/              增量导入、组装实体、上下文建模
│   ├── storage/             存储接口和契约测试
│   ├── storage-sqlite/      SQLite 实现
│   └── server/              HTTP / SSE 服务、ingest worker 宿主、隐私遮蔽
├── fixtures/                从真实会话脱敏得到的测试数据
├── scripts/                 依赖规则检查、fixture 采集和脱敏、浏览器冒烟测试
├── docs/                    本文、设计文档、技术架构、建表语句
├── package.json  pnpm-workspace.yaml  tsconfig.base.json  tsconfig.json
├── biome.json  vitest.config.ts
└── README.md  CONTRIBUTING.md
```

## 4. 包的依赖关系

```
                         ┌──────────┐
                         │  model   │  纯类型：实体、ObsEvent、RawRef、API 类型
                         └────┬─────┘
          ┌──────────────┬────┴─────────┬───────────────┐
          ▼              ▼              ▼               ▼
   ┌────────────┐ ┌─────────────┐ ┌────────────┐ ┌────────────┐
   │   source   │ │ adapter-*   │ │  storage   │ │    web     │
   │ 文件发现/读取│ │ 原始行→事件  │ │ 接口+契约测试│ │ (只用类型)  │
   └─────┬──────┘ └──────┬──────┘ └─────┬──────┘ └────────────┘
         │               │              ▼
         ├───────┬───────┘       ┌──────────────┐
         │       ▼               │storage-sqlite│
         │ ┌──────────┐          └──────┬───────┘
         │ │  ingest  │─────(接口)──────┤
         │ └────┬─────┘                 │
         │      ▼                       ▼
         │ ┌────────────────────────────────┐
         └▶│             server             │  选存储实现、起 worker、HTTP/SSE
           └───────────────┬────────────────┘
                           ▼
                     ┌──────────┐
                     │   cli    │
                     └──────────┘
```

规则（`scripts/check-deps.ts` 在 `pnpm lint` 时检查）：

- `model` 不依赖任何包。
- `adapter-*` 只依赖 `model`，不碰文件系统和数据库，可以纯用 fixture 测试。
- `source` 只依赖 `model`，不理解记录内容。
- `ingest` 只依赖存储**接口**，不依赖任何具体实现。
- `storage-sqlite` 额外依赖 `source`，只为通过 `source/open.ts` 回读原始记录。
- 只有 `server` 知道用的是哪个存储实现。
- `web` 只从 `model` 引入类型和纯函数，通过 HTTP 与后端通信。

## 5. 核心数据模型

定义在 `packages/model/src/entities.ts`，完整说明见 [design.md §3](design.md)。

| 实体 | 含义 |
|---|---|
| Session | 一个会话；ID 为 `claude:<uuid>`、`codex:<uuid>`，子 agent 为 `claude:<uuid>/agent-<id>`；`parent` 指向父会话中发起它的那次调用 |
| Turn | 一轮：一次用户（或系统）输入到 agent 停下；触发方式为 human / queued / system / subagent |
| Step | 一步：一次模型请求和它的响应；带 usage、`contextTokens`（画曲线用）、`contextEpoch`（每次压缩加 1） |
| ContentBlock | 内容块：text / thinking / reasoning / tool_use / tool_result / image / attachment / summary / meta |
| ToolCall | 工具调用；状态为 pending / ok / error / denied / interrupted |
| HookRun | hook 的运行记录 |
| Compaction | 一次压缩：触发方式、压缩前后 token、被遮蔽的条目范围 `shadowed`、原样保留的 `keptRefs`、摘要，以及 `missing`（未记录的信息） |
| ContextItem | 上下文窗口模型：每条内容在哪一步进入、哪一步被哪次压缩移出 |
| RequestHeader | 系统提示词 + 工具定义的快照，按 sha256 去重 |

实体的对外 ID 为 `<sessionId>#<类型字母><seq>`，类型字母：`t` 轮、`s` 步、`b` 内容块、`c` 工具调用、`k` 压缩、`x` 上下文条目。例如 `claude:<uuid>#s12` 是第 12 步。

## 6. 各包内部结构

### 6.1 `packages/model`

| 文件 | 职责 |
|---|---|
| `entities.ts` | 实体类型（见上一节） |
| `events.ts` | ObsEvent 可辨识联合类型，适配器的输出 |
| `adapter.ts` | Adapter、Parser（`push` / `flush` / `safePoint`）、ParseContext 接口 |
| `raw.ts` | RawRecord、RawRef、DiscoveredFile |
| `raw-request.ts` | 原始请求的拆块和还原 |
| `ids.ts` | 会话 ID 和实体 ID 的构造和解析 |
| `api.ts` | server 与 web 共用的接口响应类型 |
| `usage.ts` | Usage 的合并和求和 |
| `context-window.ts` | 模型 ID → 上下文窗口大小 |
| `privacy.ts` | 账号字段、值替换和截断遮蔽规则 |

### 6.2 `packages/source`

| 文件 | 职责 |
|---|---|
| `roots.ts` | 默认根目录 |
| `discover.ts` | 扫描根目录，识别文件角色（main / subagent / subagent_meta） |
| `reader.ts` | 从给定偏移读取、按换行切分、保留半行 |
| `zstd.ts` | `.zst` 流式解码、按行读、前缀探测和完整校验 |
| `watcher.ts` | `fs.watch` + 定时 stat 兜底，带防抖 |
| `fingerprint.ts` / `identity.ts` | 头部 hash、尾部指纹；判断追加还是改写；Codex 同一线程多份副本选主副本 |
| `open.ts` | 打开源文件的唯一入口：只开普通文件、不跟随符号链接 |
| `liveness.ts` | 判断会话是否仍在运行 |
| `import.ts` | 手动导入：收集文件、按内容识别 agent 和会话 |
| `raw-bodies.ts` | 只读原始请求目录 |

### 6.3 `packages/adapter-claude-code` 和 `packages/adapter-codex`

两者实现同一个 Adapter 接口：输入一行行的 RawRecord，输出 ObsEvent；`ADAPTER_VERSION` 在解析规则变化时加 1，落后的会话会被自动重建。

Codex 会话仍在写入时，解析器可能暂存最后一步的输出或用量，也可能暂存子线程继承的历史。扫描发现会话已结束后，即使文件没有新增字节，也会把暂存内容写入。旧库通过一次性检查点修复接入同一条收尾路径，不需要提升 `ADAPTER_VERSION` 或手动重建。

- Claude Code：`parser.ts` 按记录类型分发到 `user.ts`（提示词、tool_result、压缩摘要）、`assistant.ts`（按 message.id 合并成 Step）、`system.ts`（attachment、compact_boundary 等）、`session.ts`（元数据、标题）；`content.ts` 转换内容块；`raw-body.ts` 处理原始请求；`state.ts` 是跨行状态。
- Codex：`parser.ts` 分发 session_meta / turn_context / response_item / event_msg / compacted；`step-boundary.ts` 切分 Step；`compacted.ts` 处理压缩；`items.ts` 转换 Responses API 条目；`header.ts` 处理系统提示词和工具定义。
- 共同的 `rules.ts`（忽略的记录类型、工具分类等规则表）和 `json.ts`（取值工具）。

### 6.4 `packages/ingest`

处理链路：

```
coordinator.ts  → file-task.ts  → (source/reader) → (adapter parser) → assembler.ts → context-model.ts → commitBatch
总控、扫描队列    单文件检查点、     读取              解析              事件 → 实体       上下文 epoch、
                 续读、存档重建                                        配对工具调用       压缩遮蔽
```

| 文件 | 职责 |
|---|---|
| `coordinator.ts` | 跑在 worker 里的总控：文件变化 → 读取 → 解析 → 组装 → 写入；扫描、导入、settle |
| `file-task.ts` | 单个文件：取检查点、判断身份变化、从 `resume_offset` 读到末尾；会话结束时写入暂存的输出；源文件删除后从原始存档重建（只有 Claude Code 保留原始记录，Codex 只保留内容 blob） |
| `assembler.ts` | ObsEvent → 实体，分配 seq，配对 tool_call 和 tool_result |
| `context-model.ts` | 维护 context_items，压缩时标记移出、epoch 加 1、解析保留的消息 |
| `batcher.ts` | 按 2000 行 / 8 MiB / 50 ms 切批 |
| `blobs.ts` | 大于 2 KiB 的内容存 blob，行里留 512 字符预览 |
| `stats.ts` | 会话统计增量累加 |
| `retention.ts` | 分片补全文索引、重新脱敏、定时清理 |
| `raw-bodies.ts` | 跟随原始请求目录的 `index.jsonl` 导入 |
| `worker.ts` | worker_thread 入口和带类型的消息协议 |

### 6.5 `packages/storage`

- `src/`：`Storage`、`IngestRepository`、`QueryRepository`、`BlobStore`、`Redactor` 接口；`IngestBatch`、`ChangeSet`、保留策略、错误类型。
- `contract/`：`runStorageContract(makeStorage)` 和各组 spec（lifecycle、ingest、query、blobs、codex、raw-bodies）。任何存储实现都跑同一套测试。

### 6.6 `packages/storage-sqlite`

| 文件 | 职责 |
|---|---|
| `index.ts` | `createSqliteStorage({ path, readOnly?, now? })` |
| `dialect.ts` / `connection.ts` | Kysely dialect；PRAGMA、`application_id` 检查、0600 权限 |
| `migrations/0001–0014` | 存档层、派生层、FTS5、各项补列和索引、导入来源、原始请求 |
| `ingest-repo.ts` | 写入：`commitBatch` 在一个 `BEGIN IMMEDIATE` 事务里完成，数据和检查点一起提交 |
| `query-repo.ts` | 读取：列表、会话树、曲线、压缩详情、第 N 步的上下文、请求快照 diff、原始记录 |
| `search.ts` | 全文索引写入、脱敏、分片补索引、查询和分页 |
| `raw-bodies.ts` | 原始请求的提交、挂接到步和压缩、过期、清理 |
| `prune.ts` | 保留策略清理、blob 回收、incremental_vacuum、dry run |
| `derived-reset.ts` / `derived-sql.ts` | 派生层版本和重置；截断时的删除和恢复 |
| `blob-store.ts` / `codec.ts` | blob：sha256 去重 + zstd 压缩 |
| `rows.ts` / `schema.ts` | 行 ↔ 实体映射；Kysely 表类型 |

数据库分两层：**存档层**（sources、files、blobs、raw_chunks）保存原文和检查点；**派生层**（会话、轮、步、内容块、工具调用、压缩、上下文条目、搜索索引）可以随时从存档层或源文件重建。

### 6.7 `packages/server`

| 文件 | 职责 |
|---|---|
| `serve.ts` | 启动：迁移、只读连接、按模式拿写锁、起 ingest-host 和 ingest-control、监听 127.0.0.1 |
| `app.ts` | Hono 路由、错误映射、Host 头检查、会改变状态的 POST 接口的同源防护 |
| `config.ts` / `storage.ts` | 读取并校验配置、创建存储实现 |
| `ingest-host.ts` | 启动 ingest worker（找不到构建产物时在主线程内运行），崩溃后退避重启，隔离反复出错的文件 |
| `ingest-control.ts` / `ingest-worker.ts` | 实时 / 手动模式和运行中切换、单次扫描和导入；worker 入口 |
| `sse.ts` | EventHub：读 change_log、按会话折叠、Last-Event-ID 补发、resync、心跳 |
| `writer-lock.ts` / `server-token.ts` | 单写者锁文件；导入接口的令牌 |
| `privacy.ts` / `account-sources.ts` | 输出前遮蔽账号字段；账号值来源（配置和 `~/.claude.json`） |
| `once.ts` / `doctor.ts` | `ingest --once`、`import`、`rebuild`、`prune`；`doctor` 检查 |
| `cleanup.ts` | Claude Code 清理期限提醒 |
| `raw-bodies-status.ts` | 原始请求的接收状态 |
| `static.ts` | 托管 web 的构建产物 |

### 6.8 `apps/web`

```
src/
  main.tsx  App.tsx（顶栏：搜索框、导入控制、进度、清理提醒）  router.ts（hash 路由）
  api/        client.ts（fetch + TanStack Query hooks）  live.ts（SSE → 查询失效，断开时 5 秒轮询）
  pages/      SessionList.tsx  SearchPage.tsx  SessionView.tsx
  components/ Ledger.tsx + ledger-rows.ts     记录列表（虚拟滚动、跟随最新）
              ContextCurve.tsx + curve-geometry.ts  上下文曲线
              Inspector.tsx                    详情面板
              ContextView.tsx                  上下文条目、压缩详情四个标签页、HeaderDiff
              RawBody.tsx                      原始请求 / 响应、设置页
              IngestControls.tsx               实时 / 手动开关、立即扫描
              blocks.tsx  common.tsx  format.ts  follow.ts  line-diff.ts
  state/      selection.ts（Zustand：选中项、当前标签、跳转目标、遮蔽淡化）
  testing/    组件测试的渲染工具和假数据
```

路由：`#/` 会话列表，`#/search?q=` 全文搜索，`#/session/<id>?turn=&step=&call=` 会话页（可带跳转目标），`#/raw-bodies` 原始请求设置页。会话页分三块：顶部上下文曲线，左侧记录列表，右侧详情面板；另有压缩标签页。所有跳转都会切回记录列表。

测试和源码放在一起：`*.test.ts` 是纯函数测试，`*.dom.test.tsx` 是 happy-dom 组件测试。

### 6.9 `apps/cli`

`cli.ts` 的 `run(argv, io)` 负责参数解析和各命令（测试在进程内直接调用），`main.ts` 只是可执行文件的包装。命令列表见 [README](../README.md#命令)。

### 6.10 `scripts` 和 `fixtures`

- `check-deps.ts`：包依赖规则检查。
- `collect-fixtures.ts` + `lib/`：从本机会话挑样本并脱敏（文本替换为等长占位符，邮箱、主机名、路径用编号占位符，结构和 ID 关联保持不变）。
- `smoke-browser.ts`：在临时 home 和空闲端口起服务，用无头浏览器跑主要页面。
- `fixtures/`：`claude-code/`（compaction、compaction-full、subagent、raw-bodies）和 `codex/`（subagent-compaction），各自带 README。

## 7. 运行时

```
┌──────────────────────── Node 进程 ────────────────────────┐
│  主线程                                                    │
│  ├─ Hono HTTP server ──── QueryRepository（只读连接）       │
│  ├─ SSE hub  ◀──────────────────────┐                      │
│  └─ ingest-host ── postMessage ──┐  │ ChangeSet            │
│                                  ▼  │                      │
│  ingest worker_thread                                      │
│  ├─ watcher（fs.watch + stat 轮询）                         │
│  ├─ coordinator → file-task → reader → parser → assembler   │
│  └─ IngestRepository（唯一的写连接）                         │
└───────────────────────────────────────────────────────────┘
          │ 读                                │ 读写
          ▼                                   ▼
   ~/.claude、~/.codex                 ~/.agent-observer/observer.db
```

- **单写者**：只有 worker 写数据库；WAL 让主线程的读不被写阻塞。进程之间用 `<db>.writer.lock` 保证只有一个写者：实时模式的 `serve` 一直持有，手动模式只在任务进行时持有；`ingest --once`、`rebuild`、`prune` 在锁被占时被拒绝，`import` 会转交给正在运行的服务。
- **两种导入模式**：`live`（默认）启动时扫描一次，之后持续监听并每 3 秒轮询兜底；`manual` 不监听，只在点"立即扫描"或运行 `import` / `ingest --once` 时导入。页面右上角可在运行中切换，不写回配置。
- **断点续读**：检查点和数据在同一个事务里提交；按字节偏移续读，重启、文件截断或改写后都能正确恢复。
- **容错**：单行解析失败只跳过该行；不认识的记录保留为"未识别记录"；单个文件失败不影响其他文件；worker 崩溃后退避重启（1 秒起翻倍，最多 30 秒）。

## 8. 一条数据的路径

```
~/.claude/projects/<project>/<session>.jsonl 追加了一行
  → source/watcher 发出文件变化（防抖 100 ms）
  → ingest/coordinator 排队 → file-task 从 resume_offset 续读（source/reader）
  → adapter-*/parser：RawRecord → ObsEvent
  → ingest/assembler + context-model：ObsEvent → 实体、上下文条目
  → storage-sqlite/ingest-repo.commitBatch：一个事务写入实体和检查点
  → worker 发 ChangeSet → server/sse 推送 change 事件
  → web/api/live 让该会话的查询失效 → 重新请求 /api/... → storage-sqlite/query-repo
```

打开一个会话时：先请求 `tree`、`turns` 和 `curve`（只是行数据，不读 blob）；记录列表滚到哪一轮才请求那一轮的详情；点开某一项时，详情面板按需请求 blob 和原始 JSON。

## 9. 隐私和安全

- 服务只监听 `127.0.0.1` 并校验 Host 头（防 DNS rebinding）。
- 除扫描、切换模式、导入这几个接口外全部只读；这几个接口只接受本页面的同源请求，导入还要求 `server.token`。
- 源文件只通过 `source/open.ts` 打开：只读普通文件、不跟随符号链接。
- 账号信息（邮箱、组织和账号 UUID）在所有接口输出、搜索结果和搜索索引里替换为 `[redacted:…]`；从不读取 `~/.codex/auth.json`。
- 数据库文件权限为 600；原始请求目录只读、从不删除。

## 10. 测试分层

| 层 | 方式 |
|---|---|
| adapter | fixture 快照测试 + 每种记录格式的小用例 |
| source | 临时目录里模拟追加、半行写入、改写、迁移成 `.zst`、删除、导入 |
| ingest | 内存仓储端到端；分多次追加与一次性导入结果必须一致 |
| storage | 契约测试，任何实现跑同一套 |
| storage-sqlite | 契约测试 + 文件数据库、权限、迁移升级、拒绝外来数据库 |
| server | `app.request()` 直接测路由；SSE、worker 宿主用真实 server |
| cli | 进程内调用 `run(argv, io)`，临时 home 里放 fixture 副本 |
| web | 纯函数单元测试 + happy-dom 组件测试 |
| 浏览器冒烟（可选） | `pnpm build && pnpm smoke:browser` |

## 11. 开发命令

```sh
pnpm install
pnpm build                              # 构建全部包
node apps/cli/dist/main.mjs serve       # 启动，打开 http://127.0.0.1:3090
pnpm typecheck                          # 类型检查
pnpm lint                               # Biome + 包依赖规则检查
pnpm test                               # 单元、契约、组件、CLI 测试
pnpm smoke:browser                      # 可选，需先 pnpm build
```

分支和 PR 流程见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 12. 里程碑

| 阶段 | 内容 |
|---|---|
| M0 | monorepo 脚手架、模型类型、仓储接口、契约测试框架、fixture 采集和脱敏 |
| M1 | SQLite 实现、Claude Code 适配器、增量导入、会话列表、记录列表和详情面板 |
| M2 | 压缩建模、context_items、上下文曲线、压缩详情、请求快照 diff |
| M3 | Codex 适配器（含 `.zst`、`archived_sessions`、改写和迁移识别） |
| M4 | 实时跟随、SSE、全文搜索、保留与清理、清理期限提醒 |
| M5 | 建索引时脱敏、快速重建、派生层重置 |
| 手动模式 | 手动导入模式、立即扫描、运行中切换、`import` 命令 |
| v2 (a) | Claude Code 原始请求和响应（已完成） |
| v2（其余） | PostgreSQL 实现和 Redactor（未开始） |
