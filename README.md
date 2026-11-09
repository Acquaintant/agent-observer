# agent-observer

在本机观察 Claude Code 和 Codex 的运行过程：每一轮、每一步、每次工具调用、子 agent，以及上下文压缩前后发生了什么。

它读取两个 agent 自己写在本地的会话记录，导入到本机的 SQLite 数据库，再用一个只监听 `127.0.0.1` 的网页展示出来。数据不会离开本机，也不会修改 Claude Code 或 Codex 的任何配置。

## 能看到什么

- **会话列表**：按工作目录分组，可以按 agent、状态、关键词筛选；子 agent 挂在父会话下面。
- **会话链路**：轮 → 步 → 工具调用 → 内容块，逐层展开；右侧详情面板显示提示词、模型输出、思考、工具输入输出、hook 运行。
- **上下文曲线**：每一步的上下文大小，压缩表现为一次陡降；可以查看"第 N 步模型看到了什么"（估算值、实际值和差额）。
- **压缩详情**：触发（压缩前占上下文窗口的比例）、被压掉的内容、摘要、压缩前后对比。
- **实时更新**：正在运行的会话写入后约 0.2 秒出现在页面上；"跟随最新"开关自动滚到新的一步。
- **全文搜索**：搜索提示词、输出和工具调用，支持中文和两个字的搜索词，点击结果跳到对应的轮、步或工具调用。
- **清理提醒**：Claude Code 默认会在 30 天后删除旧会话记录，快到期时提醒；源文件被删除后，已导入的数据仍然保留。

## 环境要求

- Node.js 24 或更高版本
- pnpm 11（`corepack enable` 后会按 `packageManager` 字段自动使用）
- macOS 或 Linux

## 快速开始

```sh
pnpm install
pnpm build
node apps/cli/dist/main.mjs serve
```

启动后打开 <http://127.0.0.1:3090>。首次启动会扫描全部会话记录并导入（几百个会话约半分钟），之后只导入新增和变化的部分。

## 命令

| 命令 | 作用 |
|---|---|
| `agent-observer serve [--port <n>] [--db <path>] [--config <path>] [--no-open] [--no-ingest]` | 启动服务：后台导入并实时监听，提供网页。`--no-ingest` 只浏览、不导入 |
| `agent-observer ingest --once` | 不启动服务，导入一次后退出 |
| `agent-observer rebuild [<session-id>]` | 从源文件重建全部会话（约 35 秒）或单个会话 |
| `agent-observer rebuild --reset-derived` | 强制重置派生数据并重新导入；会先列出将丢失的会话 |
| `agent-observer prune [--dry-run]` | 按保留规则清理旧会话的大块内容（会话结构永久保留） |
| `agent-observer doctor` | 检查配置、数据库、数据来源和清理提醒 |

同一时间只能有一个进程写数据库：`serve` 运行时，另一个终端里的 `ingest`、`rebuild`、`prune` 会被拒绝。

## 数据从哪里来

| Agent | 默认读取的目录 |
|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl`（含子 agent 记录） |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`、`~/.codex/archived_sessions/` |

服务运行时用 `fs.watch` 监听这些目录，并每 3 秒轮询一次作为兜底。导入按字节偏移续读，重启、文件截断或改写后都能正确恢复。

## 配置

配置文件在 `~/.agent-observer/config.json`，所有字段都可省略：

```json
{
  "port": 3090,
  "storage": { "kind": "sqlite", "path": "~/.agent-observer/observer.db" },
  "sources": {
    "claude-code": { "enabled": true, "roots": ["~/.claude/projects"] },
    "codex": { "enabled": true, "roots": ["~/.codex/sessions", "~/.codex/archived_sessions"] }
  },
  "ingest": { "pollIntervalMs": 3000 },
  "retention": {
    "pruneAfterDays": 180,
    "maxDbBytes": 2147483648,
    "auto": false,
    "intervalHours": 6
  },
  "privacy": {
    "extraValues": [],
    "claudeJsonPath": "~/.claude.json"
  }
}
```

- `sources.*.roots`：可以加入其他目录（例如从别的机器拷来的会话记录），重启后一起扫描和监听。
- `retention`：自动清理默认关闭；`prune --dry-run` 和网页上的提示会显示可以释放多少空间。
- `privacy.extraValues`：额外需要遮蔽的值（例如 Codex 账号的邮箱）。修改后重启服务，已有的搜索索引会自动重新遮蔽。

## 隐私

- 服务只监听 `127.0.0.1`，并校验请求的 Host 头；所有接口都是只读的。
- 账号信息（邮箱、组织和账号 UUID）从 `~/.claude.json` 的 `oauthAccount` 和会话记录里学到，在所有接口、搜索结果和搜索索引里都替换为 `[redacted:…]`。
- 从不读取 `~/.codex/auth.json`；Codex 账号邮箱需要自己加到 `privacy.extraValues`。
- 数据库文件权限为 `600`。

## 目录结构

```
apps/
  cli/                 agent-observer 命令
  web/                 网页（React + TanStack Query）
packages/
  model/               统一的数据模型（会话、轮、步、工具调用、压缩、上下文条目）
  source/              发现和读取会话文件（含 .zst 流式解压、副本识别）
  adapter-claude-code/ Claude Code 记录 → 统一事件
  adapter-codex/       Codex 记录 → 统一事件
  ingest/              增量导入、组装、上下文模型、清理
  storage/             仓储接口、契约测试
  storage-sqlite/      SQLite 实现（node:sqlite + Kysely）、迁移、全文索引
  server/              HTTP 接口、实时推送、隐私遮蔽
fixtures/              从真实会话脱敏得到的测试数据
docs/                  设计文档、技术架构、建表语句
scripts/               依赖规则检查、测试数据采集、浏览器冒烟测试
```

## 开发

```sh
pnpm build          # 构建全部包
pnpm typecheck      # 类型检查
pnpm lint           # Biome + 包依赖规则检查
pnpm test           # 单元、契约、组件、CLI 测试
pnpm smoke:browser  # 可选：用无头 Chrome 跑一遍主要页面（需先 pnpm build）
```

分支和 PR 流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [设计文档](docs/design.md)：需求决策、数据模型、两个 agent 的记录映射、存储、导入、接口和界面
- [技术架构](docs/architecture.md)：包划分、依赖规则、各模块职责、测试策略
- [建表语句](docs/schema.sql)

## 进度

v1（M0–M5）已完成。v2 计划接入 Claude Code 的原始请求记录（补齐压缩提示词和原始输出）、Codex 的 OTel 计时数据、PostgreSQL 存储和远端写入前的密钥脱敏。

## 许可

MIT
