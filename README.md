# agent-observer

在本机观察 Claude Code 和 Codex 的运行过程：每一轮、每一步、每次工具调用、子 agent，以及上下文压缩前后发生了什么。

它读取两个 agent 自己写在本地的会话记录，导入到本机的 SQLite 数据库，再用一个只监听 `127.0.0.1` 的网页展示出来。数据不会离开本机，也不会修改 Claude Code 或 Codex 的任何配置。

## 能看到什么

- **会话列表**：按工作目录分组，可以按 agent、状态、关键词筛选；子 agent 挂在父会话下面。
- **会话链路**：轮 → 步 → 工具调用 → 内容块，逐层展开；右侧详情面板显示提示词、模型输出、思考、工具输入输出、hook 运行。
- **上下文曲线**：每一步的上下文大小，压缩表现为一次陡降；可以查看"第 N 步模型看到了什么"（估算值、实际值和差额）。
- **压缩详情**：触发（压缩前占上下文窗口的比例）、被压掉的内容、摘要、压缩前后对比。
- **实时更新**：正在运行的会话写入后约 0.2 秒出现在页面上；"跟随最新"开关自动滚到新的一步。
- **手动模式**：不想持续监听时，可以切到手动，只在点"立即扫描"时导入；页面上的"实时 / 手动"开关随时切换。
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
| `agent-observer serve [--port <n>] [--db <path>] [--config <path>] [--no-open] [--manual]` | 启动服务并提供网页。默认是实时模式：后台导入并持续监听。`--manual` 是手动模式：不监听，只在需要时扫描（`--no-ingest` 是它的旧名字） |
| `agent-observer ingest --once` | 不启动服务，扫描并导入一次后退出 |
| `agent-observer import <文件或目录>... [--agent claude-code\|codex]` | 导入任意位置的会话文件（`.jsonl` / `.jsonl.zst`，目录会被递归查找），自动识别是哪个 agent 的记录 |
| `agent-observer rebuild [<session-id>]` | 从源文件重建全部会话（约 35 秒）或单个会话 |
| `agent-observer rebuild --reset-derived` | 强制重置派生数据并重新导入；会先列出将丢失的会话 |
| `agent-observer rebuild --raw-bodies` | 把因过期（或文件当时不在）而没有内容的原始请求，从目录里还在的文件重新读入；只读仍在保留期限内的 |
| `agent-observer prune [--dry-run]` | 按保留规则清理旧会话的大块内容（会话结构永久保留） |
| `agent-observer doctor` | 检查配置、数据库、数据来源和清理提醒 |

同一时间只能有一个进程写数据库：实时模式的 `serve` 运行时，另一个终端里的 `ingest`、`rebuild`、`prune` 会被拒绝；`import` 例外，它会把请求转交给正在运行的服务。手动模式的 `serve` 空闲时不占用数据库的写入权，这些命令可以照常使用。

## 三种使用方式

| 方式 | 怎么用 |
|---|---|
| 实时（默认） | `agent-observer serve`：启动时扫描一次，之后持续监听，新内容自动出现 |
| 手动 | `agent-observer serve --manual`（或配置 `ingest.mode: "manual"`）：需要更新时点页面上的"立即扫描"，或在另一个终端运行 `agent-observer ingest --once` |
| 一次性导入 | `agent-observer import <路径>`：导入默认目录之外的文件，例如从别的机器拷来的会话记录 |

页面右上角的"实时 / 手动"开关可以在运行中切换模式，不用重启；切换不会写入配置，下次启动仍按配置或启动参数。实时模式下也可以点"立即扫描"，马上扫描一次而不必等轮询。

通过 `import` 导入的文件只导入一次，不持续监听；之后的扫描会检查它是否有变化，文件被删除后已导入的数据仍然保留。

## 数据从哪里来

| Agent | 默认读取的目录 |
|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl`（含子 agent 记录） |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`、`~/.codex/archived_sessions/` |

实时模式下，服务用 `fs.watch` 监听这些目录，并每 3 秒轮询一次作为兜底。导入按字节偏移续读，重启、文件截断或改写后都能正确恢复。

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
  "ingest": { "mode": "live", "pollIntervalMs": 3000 },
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

- `sources.*.roots`：可以加入其他目录，重启后一起扫描和监听。只想导入一次的文件用 `agent-observer import`。
- `ingest.mode`：`live`（默认）或 `manual`。自动清理（`retention.auto`）只在实时模式下运行。
- `retention`：自动清理默认关闭；`prune --dry-run` 和网页上的提示会显示可以释放多少空间。
- `privacy.extraValues`：额外需要遮蔽的值（例如 Codex 账号的邮箱）。修改后重启服务，已有的搜索索引会自动重新遮蔽。

## 原始请求（可选）

只对 Claude Code 有效。开启后，每一步都能看到真正发给模型的请求（system、工具定义、消息、参数）和原始响应，压缩详情里能看到压缩时用的提示词（也能搜到），“第 N 步模型看到了什么”旁边多出取自请求本身的精确数字。

agent-observer 不会替你开启，也不会改 Claude Code 的配置。自己加一行（shell 配置文件里，或写进用户级的 `~/.claude/settings.json` 的 `env`；项目级 settings 里写了不生效），然后新开会话：

```sh
mkdir -p ~/.agent-observer/raw-bodies
export OTEL_LOG_RAW_API_BODIES=file:$HOME/.agent-observer/raw-bodies
```

- 这个开关没有正式文档，可能随 Claude Code 版本变化；`agent-observer doctor` 和页面顶栏的“原始请求”会显示是否在接收。
- 那个目录是你的：agent-observer 只读，从不删除里面的文件，它会一直增长，需要你自己清理。已导入的内容在数据库里，删文件不影响查看。
- 数据库里的原始内容默认保留 30 天（`retention.rawBodies.maxAgeDays`，设为 `0` 表示永久保留），到期后自动清除——每次扫描结束时检查，不需要运行 `prune`，也和 `retention.auto` 无关。清除的只是数据库里的内容，目录里的文件不动。把期限改大不会让已清除的内容自己回来（时钟错了、期限设小了时）：文件还在的话，运行 `agent-observer rebuild --raw-bodies`。
- 没有开启时页面上不会出现任何相关内容；入口是顶栏的“原始请求”。
- 目录可以用配置 `sources.claude-code.rawBodiesDir` 改。Codex 不提供请求内容，没有这一项。

## 隐私

- 服务只监听 `127.0.0.1`，并校验请求的 Host 头。
- 除了"立即扫描"、切换模式和导入这几个接口，其余接口都是只读的。这几个接口只接受来自本页面的请求，其他网站的页面无法调用；导入接口还需要一个只有你能读的令牌（数据库所在目录下的 `server.token`，每次启动重新生成），由 `agent-observer import` 自动带上。
- 只读取普通的 `.jsonl` / `.jsonl.zst` 会话文件，不跟随符号链接文件。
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

- [项目总览](docs/overview.md)：项目介绍、目录和包结构、数据流、运行时，先读这一份
- [设计文档](docs/design.md)：需求决策、数据模型、两个 agent 的记录映射、存储、导入、接口和界面
- [技术架构](docs/architecture.md)：包划分、依赖规则、各模块职责、测试策略
- [建表语句](docs/schema.sql)

## 许可

MIT
