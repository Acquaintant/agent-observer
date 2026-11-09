-- agent-observer 存储结构（SQLite 参考版本）
-- 实际建表以 packages/storage-sqlite 中的 Kysely migration 为准；本文件用于评审和对照。
-- 约定：时间为毫秒 epoch 整数；JSON 存为 TEXT；每个派生实体都带 RawRef：
--   raw_file_id, raw_line, raw_offset, raw_len
-- INTEGER 主键 id 只是内部代理键，从不对外暴露；对外 ID 一律是业务键：会话 ID、
--   实体 ID `<sessionId>#<t|s|b|c|k|x><seq>`、RequestHeader / blob 的 sha256 hex。

-- 只在建库时设置一次
PRAGMA page_size = 8192;
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA application_id = 0x414F4253;  -- 'AOBS'
-- 每次打开时设置
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;

-- ============================================================
-- 元数据
-- ============================================================
CREATE TABLE schema_migrations(
  version    INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;

CREATE TABLE app_state(  -- store_id（建库时写一次的随机 UUID）, derived_schema_version（派生层版本；低于 DERIVED_SCHEMA_VERSION 时 migrate 清空派生层并重置检查点，design.md §5.4 第 6 步；没有这个键的旧库按 1）, private_values, change_log_trimmed_through, search_backfill, search_optimize, search_mask（索引所用账号值集合的 SHA-256）
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- ============================================================
-- 存档层：重建派生层时不动，只通过编号迁移修改
-- ============================================================
CREATE TABLE sources(
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('claude-code', 'codex')),
  root_path      TEXT NOT NULL UNIQUE,
  archive_policy TEXT NOT NULL CHECK (archive_policy IN ('raw', 'blobs')), -- claude-code=raw, codex=blobs
  -- 0013：文件从哪来。'root' = 配置的根目录（会被扫描）；'import' = 手动导入的文件所属的来源，
  -- 每个 agent 一行，root_path 为 'import:<agent>'（不是文件系统路径）。design.md §5.4 第 8 步
  origin         TEXT NOT NULL DEFAULT 'root' CHECK (origin IN ('root', 'import'))
) STRICT;

CREATE TABLE files(
  id                INTEGER PRIMARY KEY,
  source_id         INTEGER NOT NULL REFERENCES sources(id),
  path              TEXT    NOT NULL UNIQUE,                    -- 导入的文件存 realpath；路径被另一个会话的文件占用后改为 'replaced:<id>:<原路径>'（不是路径，从不打开）
  role              TEXT    NOT NULL CHECK (role IN ('main', 'subagent', 'subagent_meta')),
  native_session_id TEXT,                               -- 用于识别改写/迁移后的同一会话
  codec             TEXT    NOT NULL DEFAULT 'none' CHECK (codec IN ('none', 'zstd')),
  dev               INTEGER,
  ino               INTEGER,
  size              INTEGER NOT NULL DEFAULT 0,
  mtime_ms          INTEGER,
  ctime_ms          INTEGER,                -- 0004: chmod-only changes retry errored files
  head_hash         BLOB,                               -- 解压后前 4 KiB 的 sha256
  committed_offset  INTEGER NOT NULL DEFAULT 0,         -- 最后一个完整换行之后的位置
  committed_line    INTEGER NOT NULL DEFAULT 0,
  resume_offset     INTEGER NOT NULL DEFAULT 0,         -- 最早一个未结束的轮的起点
  resume_line       INTEGER NOT NULL DEFAULT 0,
  tail_fp           BLOB,                               -- committed_offset 之前 4 KiB 的 sha256
  adapter_version   INTEGER NOT NULL DEFAULT 0,
  status            TEXT    NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'idle', 'missing', 'superseded', 'error')),
  superseded_by     INTEGER REFERENCES files(id),       -- .jsonl → .jsonl.zst；sessions → archived_sessions
  missing_since     INTEGER,
  last_error        TEXT,
  last_ingest_at    INTEGER
) STRICT;
CREATE INDEX files_native ON files(native_session_id);
CREATE INDEX files_status ON files(status);

CREATE TABLE blobs(  -- 按内容去重；有意用 rowid 表（大行在 WITHOUT ROWID 下性能差）
  id         INTEGER PRIMARY KEY,
  hash       BLOB    NOT NULL UNIQUE,                   -- 原始字节的 sha256
  codec      INTEGER NOT NULL,                          -- 0=none, 1=zstd
  raw_len    INTEGER NOT NULL,
  media_type TEXT    NOT NULL DEFAULT 'text/plain',
  data       BLOB    NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE raw_chunks(  -- 原始行，只有 archive_policy='raw' 的来源写入
  file_id      INTEGER NOT NULL REFERENCES files(id),
  start_offset INTEGER NOT NULL,
  end_offset   INTEGER NOT NULL,
  start_line   INTEGER NOT NULL,
  line_count   INTEGER NOT NULL,
  codec        INTEGER NOT NULL,
  data         BLOB    NOT NULL,                        -- [start, end) 的 zstd，约 512 KiB 原文
  PRIMARY KEY (file_id, start_offset)
) STRICT;

-- 迁移 0014：Claude Code 原始请求和响应（design.md §4.4、§5.3）。存档层：派生层重置保留这三张表，只清链接列
CREATE TABLE raw_body_dirs(  -- 一个原始请求目录的 index.jsonl 读到哪了
  id               INTEGER PRIMARY KEY,
  path             TEXT    NOT NULL UNIQUE,
  dev              INTEGER,
  ino              INTEGER,
  size             INTEGER NOT NULL DEFAULT 0,
  mtime_ms         INTEGER,
  head_hash        BLOB,
  committed_offset INTEGER NOT NULL DEFAULT 0,
  committed_line   INTEGER NOT NULL DEFAULT 0,
  bad_lines        INTEGER NOT NULL DEFAULT 0,         -- 读不懂、跳过的索引行数
  given_up_mtime   INTEGER,                            -- 已放弃的 body 上次全部看过一遍时目录的 mtime（微秒）；目录没变就不再看
  sweep_mtime      INTEGER,                            -- 正在看的这一遍开始时目录的 mtime（每趟扫描看一批）；NULL = 没有在看
  sweep_after      INTEGER NOT NULL DEFAULT 0          -- 这一遍看到了哪（raw_bodies.id）
) STRICT;

CREATE TABLE raw_bodies(  -- 一次被捕获的 API 调用
  id               INTEGER PRIMARY KEY,
  dir_id           INTEGER NOT NULL REFERENCES raw_body_dirs(id),
  session_id       TEXT    NOT NULL,                   -- 索引行的会话（'claude:<uuid>'）；可能还没导入，所以没有外键
  request_id       TEXT    NOT NULL,
  message_id       TEXT,                               -- = steps.native_request_id，按它挂到步上
  message_uuid     TEXT,
  query_source     TEXT    NOT NULL,                   -- sdk / repl_main_thread / compact / …（不限定取值）
  model            TEXT,
  at               INTEGER NOT NULL,                   -- 索引行的时间戳；没有时是第一次读到这一行的时间
  age_at           INTEGER NOT NULL,                   -- 这次调用算作发生的时间（保留期限和等待都按它）：at，at 在未来时是第一次读到的时间
  index_line       INTEGER NOT NULL,
  request_file     TEXT,
  response_file    TEXT,
  status           TEXT    NOT NULL
                   CHECK (status IN ('ok', 'pending', 'request_missing', 'response_missing',
                                     'expired', 'pruned')),  -- expired / pruned 是终态
  attempts         INTEGER NOT NULL DEFAULT 0,         -- 看过几次它的文件
  files_sig        TEXT,                               -- 上次看时两个文件的样子 '<size>:<mtime>|<size>:<mtime>'（'-' = 不在）；变了才重读
  thread_type      TEXT,                               -- create（完整上下文）| continue（只有新增）
  prev_message_id  TEXT,
  params           TEXT,                               -- JSON：请求里除 system / tools / messages / metadata.user_id 以外的部分
  extra            TEXT,                               -- JSON：索引行里不认识的字段
  cache_marks      TEXT,                               -- JSON：从各块里拿出来的 cache_control 标记 [{part, path, value, index}]
  layout           TEXT,                               -- JSON：请求的布局 {keys, pieces, systemString?}，还原整份请求用
  request_bytes    INTEGER,
  response_bytes   INTEGER,
  response_content_bytes INTEGER,                      -- 响应里 content 的字节数（之后的 continue 请求的上下文里有的那部分）
  response_blob_id INTEGER REFERENCES blobs(id),
  prompt_blob_id   INTEGER REFERENCES blobs(id),       -- 压缩提示词（compact 调用）；内容过期后仍保留
  prompt_bytes     INTEGER,
  link_session_id  TEXT,                               -- 派生的链接：挂到哪个会话的哪一步 / 哪个压缩；重置和 rebuild 时清空再重建
  step_seq         INTEGER,
  compaction_seq   INTEGER,                            -- 一个压缩可以有不止一次调用
  summary_call     INTEGER,                            -- compact 调用：1 = 生成摘要的那一次；NULL = 还没判断过。不随链接清空
  UNIQUE (dir_id, request_id)
) STRICT;
CREATE INDEX raw_bodies_session ON raw_bodies(session_id, message_id);
CREATE INDEX raw_bodies_link ON raw_bodies(link_session_id, step_seq) WHERE link_session_id IS NOT NULL;
CREATE INDEX raw_bodies_age ON raw_bodies(age_at) WHERE status NOT IN ('expired', 'pruned');
CREATE INDEX raw_bodies_waiting ON raw_bodies(dir_id) WHERE status IN ('pending', 'request_missing', 'response_missing');
-- app_state('raw_bodies_expiry') = {"at", "bodies"}：最近一次清除了内容的自动过期
CREATE INDEX raw_bodies_response_blob_id ON raw_bodies(response_blob_id) WHERE response_blob_id IS NOT NULL;
CREATE INDEX raw_bodies_prompt_blob_id ON raw_bodies(prompt_blob_id) WHERE prompt_blob_id IS NOT NULL;

CREATE TABLE raw_body_parts(  -- 请求拆成的块：每个 system block、工具定义、消息各一个按内容寻址的 blob，请求之间共享
  body_id INTEGER NOT NULL REFERENCES raw_bodies(id) ON DELETE CASCADE,
  ord     INTEGER NOT NULL,                            -- 请求里的顺序：system…、tools…、messages…
  kind    TEXT    NOT NULL CHECK (kind IN ('system', 'tool', 'message')),
  role    TEXT,                                        -- 消息的 role
  name    TEXT,                                        -- 工具名
  blob_id INTEGER NOT NULL REFERENCES blobs(id),
  bytes   INTEGER NOT NULL,
  PRIMARY KEY (body_id, ord)
) STRICT, WITHOUT ROWID;
CREATE INDEX raw_body_parts_blob_id ON raw_body_parts(blob_id);
-- 同一迁移：CREATE INDEX steps_native_request_id ON steps(native_request_id) WHERE native_request_id IS NOT NULL;

-- ============================================================
-- 派生层：可从源文件或 raw_chunks 重建
-- ============================================================
CREATE TABLE sessions(
  id                  TEXT PRIMARY KEY,                 -- 'claude:<uuid>' | 'codex:<uuid>' | 'claude:<uuid>/agent-<id>'
  agent               TEXT NOT NULL CHECK (agent IN ('claude-code', 'codex')),
  native_id           TEXT NOT NULL,
  parent_session_id   TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  root_session_id     TEXT NOT NULL,                    -- 顶层会话为自身
  parent_tool_call_id TEXT,                             -- 父会话中发起它的调用的 native_call_id
  agent_type          TEXT,
  agent_name          TEXT,
  depth               INTEGER NOT NULL DEFAULT 0,
  cwd                 TEXT,
  git_branch          TEXT,
  title               TEXT,
  first_prompt        TEXT,
  model               TEXT,
  cli_version         TEXT,
  started_at          INTEGER,
  last_event_at       INTEGER,
  ended_at            INTEGER,
  status              TEXT NOT NULL DEFAULT 'live'
                      CHECK (status IN ('live', 'idle', 'ended', 'source_missing', 'pruned')),
  -- 统计：导入时增量累加
  turn_count          INTEGER NOT NULL DEFAULT 0,
  step_count          INTEGER NOT NULL DEFAULT 0,
  tool_call_count     INTEGER NOT NULL DEFAULT 0,
  tool_error_count    INTEGER NOT NULL DEFAULT 0,
  compaction_count    INTEGER NOT NULL DEFAULT 0,
  subagent_count      INTEGER NOT NULL DEFAULT 0,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens    INTEGER NOT NULL DEFAULT 0,
  peak_context_tokens INTEGER,
  last_context_tokens INTEGER,
  context_window      INTEGER,
  revision            INTEGER NOT NULL DEFAULT 0,       -- 每次写入事务加 1，驱动 SSE
  adapter_version     INTEGER NOT NULL,
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER
) STRICT;
CREATE INDEX sessions_recent ON sessions(last_event_at DESC) WHERE parent_session_id IS NULL;
CREATE INDEX sessions_root   ON sessions(root_session_id, started_at);
CREATE INDEX sessions_parent ON sessions(parent_session_id);
CREATE INDEX sessions_cwd    ON sessions(cwd, last_event_at DESC);

CREATE TABLE session_files(
  session_id TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  file_id    INTEGER NOT NULL REFERENCES files(id),
  ord        INTEGER NOT NULL,
  PRIMARY KEY (session_id, file_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE session_links(
  parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  child_session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('subagent', 'spawn', 'resume', 'fork')),
  via_tool_call_id  TEXT,                               -- native_call_id
  meta              TEXT,                               -- JSON，比如 .meta.json 的内容
  PRIMARY KEY (parent_session_id, child_session_id, kind)
) STRICT, WITHOUT ROWID;
CREATE INDEX session_links_child ON session_links(child_session_id);

CREATE TABLE request_headers(
  id               INTEGER PRIMARY KEY,
  hash             BLOB    NOT NULL UNIQUE,             -- sha256(规范化的 system || tools || params)
  system_blob_id   INTEGER REFERENCES blobs(id),
  tools_blob_id    INTEGER REFERENCES blobs(id),
  tool_count       INTEGER,
  tool_names       TEXT,                                -- JSON 数组，用于 diff
  model            TEXT,
  params           TEXT,                                -- JSON
  system_tokens_est INTEGER,
  tools_tokens_est  INTEGER,
  first_seen_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE turns(
  id              INTEGER PRIMARY KEY,
  session_id      TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq             INTEGER NOT NULL,
  native_id       TEXT,
  trigger         TEXT,                                 -- human | queued | system | subagent
  started_at      INTEGER,
  ended_at        INTEGER,
  duration_ms     INTEGER,
  status          TEXT    NOT NULL CHECK (status IN ('open', 'completed', 'interrupted', 'error')),
  prompt_block_id INTEGER,
  prompt_preview  TEXT,
  step_count      INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  UNIQUE (session_id, seq)
) STRICT;

CREATE TABLE steps(  -- 一次模型请求
  id                 INTEGER PRIMARY KEY,
  session_id         TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id            INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  seq                INTEGER NOT NULL,
  seq_in_turn        INTEGER NOT NULL,
  native_request_id  TEXT,                              -- Claude message.id；Codex response_id
  model              TEXT,
  effort             TEXT,
  request_header_id  INTEGER REFERENCES request_headers(id),
  context_epoch      INTEGER NOT NULL DEFAULT 0,        -- 每次压缩加 1
  started_at         INTEGER,
  ended_at           INTEGER,
  ttft_ms            INTEGER,
  stop_reason        TEXT,
  error              TEXT,
  input_tokens       INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  output_tokens      INTEGER,
  reasoning_tokens   INTEGER,
  context_tokens     INTEGER,                           -- input + cache_read + cache_write，由 ingest 计算
  usage_source       TEXT,                              -- reported | estimated | missing
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  UNIQUE (session_id, seq)
) STRICT;
CREATE INDEX steps_curve  ON steps(session_id, seq, context_tokens, output_tokens, context_epoch);  -- 覆盖索引
CREATE INDEX steps_turn   ON steps(turn_id, seq_in_turn);
CREATE INDEX steps_header ON steps(request_header_id);
CREATE UNIQUE INDEX steps_native ON steps(session_id, native_request_id) WHERE native_request_id IS NOT NULL;

CREATE TABLE content_blocks(
  id          INTEGER PRIMARY KEY,
  session_id  TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id     INTEGER REFERENCES turns(id) ON DELETE CASCADE,
  step_id     INTEGER REFERENCES steps(id) ON DELETE CASCADE,   -- 用户输入、工具结果为 NULL
  seq         INTEGER NOT NULL,                                 -- 会话内全局顺序
  role        TEXT    NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool', 'developer')),
  kind        TEXT    NOT NULL,   -- text|thinking|reasoning|tool_use|tool_result|image|attachment|meta|summary
  text        TEXT,               -- ≤ 2 KiB 时为全文，否则为 512 字符预览
  blob_id     INTEGER REFERENCES blobs(id),
  byte_len    INTEGER NOT NULL DEFAULT 0,
  tokens_est  INTEGER,
  flags       INTEGER NOT NULL DEFAULT 0,  -- 位：meta、sidechain、synthetic、encrypted、compact_summary
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  UNIQUE (session_id, seq)
) STRICT;
CREATE INDEX blocks_step ON content_blocks(step_id);
CREATE INDEX blocks_blob ON content_blocks(blob_id) WHERE blob_id IS NOT NULL;
CREATE INDEX blocks_turn ON content_blocks(turn_id, seq);

CREATE TABLE tool_calls(
  id                  INTEGER PRIMARY KEY,
  session_id          TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id             INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  step_id             INTEGER NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  native_call_id      TEXT    NOT NULL,
  name                TEXT    NOT NULL,
  kind                TEXT,               -- builtin|mcp|custom|shell|subagent
  input_json          TEXT,
  input_blob_id       INTEGER REFERENCES blobs(id),
  input_summary       TEXT,
  output_preview      TEXT,
  output_blob_id      INTEGER REFERENCES blobs(id),
  output_bytes        INTEGER,
  output_block_id     INTEGER REFERENCES content_blocks(id),
  status              TEXT    NOT NULL CHECK (status IN ('pending', 'ok', 'error', 'denied', 'interrupted')),
  exit_code           INTEGER,
  started_at          INTEGER,
  ended_at            INTEGER,
  duration_ms         INTEGER,
  subagent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  result_raw_line     INTEGER,
  result_raw_offset   INTEGER,
  result_raw_len      INTEGER,
  -- 0006（M3）：结构化执行详情的 JSON（Codex 执行的命令、退出码、耗时、文件改动 diff），
  -- 与 output 相同：≤ 2 KiB 内联，否则 512 字符预览 + blob
  extra_preview       TEXT,
  extra_blob_id       INTEGER,  -- 引用 blobs(id)；ALTER 加列不带 REFERENCES，清扫靠 BLOB_REFS
  extra_bytes         INTEGER,
  UNIQUE (session_id, native_call_id)
) STRICT;
CREATE INDEX tool_calls_step    ON tool_calls(step_id, seq);
CREATE INDEX tool_calls_name    ON tool_calls(name, status);
CREATE INDEX tool_calls_sub     ON tool_calls(subagent_session_id) WHERE subagent_session_id IS NOT NULL;
CREATE INDEX tool_calls_pending ON tool_calls(session_id) WHERE status = 'pending';
CREATE INDEX tool_calls_turn    ON tool_calls(turn_id, seq);
CREATE UNIQUE INDEX tool_calls_session_seq ON tool_calls(session_id, seq);

CREATE TABLE hook_runs(
  id             INTEGER PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  turn_id        INTEGER REFERENCES turns(id) ON DELETE CASCADE,
  step_id        INTEGER,
  tool_call_id   TEXT,  -- native_call_id
  event          TEXT NOT NULL,         -- PreToolUse|PostToolUse|Stop|SessionStart|UserPromptSubmit|…
  hook_command   TEXT,
  decision       TEXT,
  exit_code      INTEGER,
  duration_ms    INTEGER,
  stdout_blob_id INTEGER REFERENCES blobs(id),
  stderr_blob_id INTEGER REFERENCES blobs(id),
  preview        TEXT,
  at             INTEGER,
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  UNIQUE (session_id, seq)
) STRICT;
CREATE INDEX hook_runs_session ON hook_runs(session_id, at);
CREATE INDEX hook_runs_tool    ON hook_runs(tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX hook_runs_turn    ON hook_runs(turn_id, seq);

CREATE TABLE compactions(
  id                   INTEGER PRIMARY KEY,
  session_id           TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq                  INTEGER NOT NULL,
  trigger              TEXT,               -- auto|manual|overflow|unknown
  at                   INTEGER,
  duration_ms          INTEGER,
  after_step_seq       INTEGER,
  before_step_seq      INTEGER,
  epoch_before         INTEGER NOT NULL,
  epoch_after          INTEGER NOT NULL,
  pre_tokens           INTEGER,
  post_tokens          INTEGER,
  shadow_from_item_seq INTEGER,            -- 被移出上下文的 context_items 范围
  shadow_to_item_seq   INTEGER,
  summary_block_id     INTEGER REFERENCES content_blocks(id),
  kept_refs            TEXT,               -- JSON：原样保留到新上下文的内容
  call_input_tokens    INTEGER,            -- 压缩调用本身的 usage（能拿到时）
  call_output_tokens   INTEGER,
  call_cache_read_tokens  INTEGER,
  call_cache_write_tokens INTEGER,
  call_reasoning_tokens   INTEGER,
  missing_fields       TEXT,               -- JSON：["prompt","summary","rawOutput",…]
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,
  UNIQUE (session_id, seq)
) STRICT;

CREATE TABLE context_items(  -- 上下文窗口模型：回答"第 N 步看到了什么"
  session_id              TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq                     INTEGER NOT NULL,
  epoch                   INTEGER NOT NULL,
  block_id                INTEGER REFERENCES content_blocks(id),
  tool_call_id            TEXT,  -- native_call_id
  kind                    TEXT    NOT NULL,   -- message|tool_use|tool_result|summary|kept|attachment
  tokens_est              INTEGER,
  added_step_seq          INTEGER NOT NULL,   -- 第一个包含它的请求
  dropped_step_seq        INTEGER,            -- 第一个不再包含它的请求
  dropped_by_compaction_id INTEGER REFERENCES compactions(id),
  raw_file_id INTEGER, raw_line INTEGER, raw_offset INTEGER, raw_len INTEGER,  -- 产生这一条的记录（0005）
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX ctx_epoch ON context_items(session_id, epoch, seq);
CREATE INDEX ctx_dropped ON context_items(dropped_by_compaction_id)
  WHERE dropped_by_compaction_id IS NOT NULL;
CREATE INDEX ctx_raw ON context_items(raw_file_id, raw_offset);

-- 迁移 0008：其余 blob 引用列的部分索引（清理时删除 blob 的外键检查要用）
CREATE INDEX tool_calls_input_blob_id ON tool_calls(input_blob_id) WHERE input_blob_id IS NOT NULL;
CREATE INDEX tool_calls_output_blob_id ON tool_calls(output_blob_id) WHERE output_blob_id IS NOT NULL;
CREATE INDEX tool_calls_extra_blob_id ON tool_calls(extra_blob_id) WHERE extra_blob_id IS NOT NULL;
CREATE INDEX hook_runs_stdout_blob_id ON hook_runs(stdout_blob_id) WHERE stdout_blob_id IS NOT NULL;
CREATE INDEX hook_runs_stderr_blob_id ON hook_runs(stderr_blob_id) WHERE stderr_blob_id IS NOT NULL;
CREATE INDEX request_headers_system_blob_id ON request_headers(system_blob_id) WHERE system_blob_id IS NOT NULL;
CREATE INDEX request_headers_tools_blob_id ON request_headers(tools_blob_id) WHERE tools_blob_id IS NOT NULL;

-- 迁移 0011：其余外键列的部分索引（删除父行时的外键检查要用；没有时 rebuild 删每个内容块都要全表扫描）
CREATE INDEX tool_calls_output_block_id ON tool_calls(output_block_id) WHERE output_block_id IS NOT NULL;
CREATE INDEX compactions_summary_block_id ON compactions(summary_block_id) WHERE summary_block_id IS NOT NULL;
CREATE INDEX context_items_block_id ON context_items(block_id) WHERE block_id IS NOT NULL;
CREATE INDEX session_files_file_id ON session_files(file_id) WHERE file_id IS NOT NULL;
CREATE INDEX files_superseded_by ON files(superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX files_source_id ON files(source_id) WHERE source_id IS NOT NULL;

-- 迁移 0012：只改数据，不改结构——旧版本写成 'ended' 的占位会话行（adapter_version = 0、没有 session_files）改为 'source_missing'（design.md §5.4 step 6）

-- 全文检索：contentless FTS5（contentless_delete = 1，不存正文；detail = none，不存位置），trigram 分词支持中文和代码片段
-- rowid = content_blocks.id，或 tool_calls.id + 2^40；写入、截断、删除都和对应的行在同一事务里（design.md §5.3）
-- 迁移 0007：app_state('search_backfill') = {"block","blockMax","tool","toolMax"}，worker 分片补齐已有行后删除
-- 迁移 0009 / 0010：按下面的定义重建（之前是带位置的、多了几个未使用的 UNINDEXED 列），并重新记下 search_backfill；
-- deletemerge = 0（删除不触发段重写，清理后 optimize 一次）
CREATE VIRTUAL TABLE search_docs USING fts5(
  body, content = '', contentless_delete = 1, tokenize = 'trigram', detail = none
);

-- 每个文档一行（迁移 0010，替换 0009 的 search_doc_sigs）：正文的 48 位 hash（没变的不重写），
-- 以及正文不能从行的内联列得到时（blob 里取的开头、被截断的输入）存的正文；NULL 表示正文就是
-- 内容块的 text，或工具调用的 name / input_summary / input_json / output_preview 用换行连起来。
-- 短词的 LIKE 扫描、候选核对和片段都读这份正文
CREATE TABLE search_bodies(
  rowid INTEGER PRIMARY KEY,   -- = search_docs 的 rowid：content_blocks.id、tool_calls.id + 2^40，或 raw_bodies.id + 2^41（压缩提示词，正文总是存着）
  sig   INTEGER NOT NULL,
  body  TEXT
) STRICT;

CREATE TABLE change_log(  -- SSE 补发用，只保留最近约 1 万条
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT    NOT NULL,
  revision   INTEGER NOT NULL,
  kind       TEXT    NOT NULL,   -- session_upsert|turn|step|tool_call|compaction|rebuild
  payload    TEXT    NOT NULL,
  at         INTEGER NOT NULL
) STRICT;
