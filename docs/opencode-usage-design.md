# OpenCode 用量查询系统 · 方案设计

> 目标：后台定时调用 OpenCode Console 内部接口，把数据落到本地 SQLite，再提供一个可统计、筛选、过滤、导出的 Web 页面。

---

## 1. 已确认的接口事实

| 接口 | 用途 | 关键限制 |
|---|---|---|
| `GET /console/api/request-logs?since=&until=&category=&limit=` | 请求明细 | `limit` **最大 100**（实测 101/200/1000/10000 全部返回 400）；`until` 可正常过滤；单页按时间倒序 |
| `GET /console/api/service-accounts?page=&pageSize=` | 服务账号 + API Key | 普通分页，当前 若干账号 |
| `GET /console/api/go/status` | Go 订阅状态与额度 | 返回 5 小时 / 周 / 月三个计量窗口，单位 microcents |

其他事实：

- 认证依赖 Cookie `__Host-console_session` + 请求头 `x-org-id`。
- 日志保留 **30 天**（`retentionDays: 30`）。
- `category` 至少包含 `inference` 与 `api`：
  - `inference`：推理请求，有 `model`、token、`cost`、`serviceAccountID` 等，但**没有** `userID`。
  - `api`：控制台 API 调用，结构不同，有 **`userID`**，没有 token/cost。
- 用 `until` 向更早时间翻页是可行的（已实测），因此增量同步不依赖 `nextCursor`。
- 实测最近 1 小时约 一百多条推理请求，按 100/页需要翻页 —— **不能靠调大 `limit` 一次拉完，必须翻页**。
- 轮询本身会产生 `category=api` 的日志，属于噪声，默认视图应过滤掉。

---

## 2. 总体架构

```
┌─────────────────────────────┐
│ OpenCode Console API        │
│  request-logs               │
│  service-accounts           │
│  go/status                  │
└──────────────┬──────────────┘
               │ Cookie + x-org-id
               ▼
┌─────────────────────────────┐
│ Collector（定时任务）        │
│  - 增量拉取（until 向过去翻页）│
│  - 去重 / upsert             │
│  - 退避重试 / Cookie 失效告警 │
└──────────────┬──────────────┘
               ▼
┌─────────────────────────────┐
│ SQLite（WAL 模式）           │
│  request_logs                │
│  service_accounts / api_keys │
│  go_status_snapshots         │
│  sync_state                  │
└──────────────┬──────────────┘
               ▼
┌─────────────────────────────┐
│ Backend API（Fastify）       │
│  聚合 / 筛选 / 分页 / 导出    │
└──────────────┬──────────────┘
               ▼
┌─────────────────────────────┐
│ Web（Vue 3 + ECharts）       │
│  仪表盘 / 请求明细 / 额度状态 │
└─────────────────────────────┘
```

**推荐技术栈**（Windows 本地可直接跑）：

- Backend：Node.js 24 + TypeScript + Fastify + `better-sqlite3`
- Frontend：Vue 3 + Vite + Element Plus + ECharts
- 调度：进程内 `setInterval`（单实例）+ 启动时补跑
- 部署：Fastify 同时托管前端静态文件，`http://127.0.0.1:8787`

> 备选：Python FastAPI + APScheduler + SQLAlchemy。功能等价，但如果本机已有 Node，推荐 Node 一套到底。

---

## 3. 数据模型

### 3.1 `request_logs`（核心明细表）

统一承载 `inference` 与 `api` 两类记录，不适用的字段留空。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS request_logs (
  id                    TEXT PRIMARY KEY,          -- 上游 id，天然幂等键
  request_id            TEXT,
  workspace_id          TEXT,
  category              TEXT NOT NULL,             -- inference | api | ...
  outcome               TEXT NOT NULL,             -- succeeded | failed | rejected
  started_at            INTEGER NOT NULL,          -- epoch ms (UTC)
  finished_at           INTEGER,
  duration_ms           INTEGER,
  protocol              TEXT,
  product               TEXT,
  path                  TEXT,
  method                TEXT,
  stream                INTEGER,
  app                   TEXT,
  session_id            TEXT,
  user_id               TEXT,                      -- 仅 category=api 有
  user_agent            TEXT,
  service_account_id    TEXT,
  service_api_key_id    TEXT,
  requested_model       TEXT,
  model                 TEXT,
  provider              TEXT,
  connection_id         TEXT,
  status_code           INTEGER,
  error_code            TEXT,
  error_message         TEXT,
  finish_reason         TEXT,
  ttft_ms               INTEGER,
  input_tokens          INTEGER,
  output_tokens         INTEGER,
  reasoning_tokens      INTEGER,
  cache_read_tokens     INTEGER,
  cache_write_tokens    INTEGER,
  cost                  REAL,                      -- USD
  provider_cost         REAL,
  country               TEXT,
  region                TEXT,
  city                  TEXT,
  attempt_count         INTEGER,
  attempts_json         TEXT,
  request_headers_json  TEXT,
  response_headers_json TEXT,
  metadata_json         TEXT,
  raw_json              TEXT,                      -- 完整原始记录，便于回溯
  synced_at             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_started          ON request_logs(started_at);
CREATE INDEX IF NOT EXISTS idx_logs_cat_started      ON request_logs(category, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_acct_started     ON request_logs(service_account_id, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_model_started    ON request_logs(model, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_outcome_started  ON request_logs(outcome, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_session          ON request_logs(session_id);
```

### 3.2 `service_accounts` / `api_keys`

```sql
CREATE TABLE IF NOT EXISTS service_accounts (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  ip_allowlist   TEXT,
  created_at     TEXT,
  raw_json       TEXT,
  last_synced_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id                 TEXT PRIMARY KEY,
  service_account_id TEXT NOT NULL REFERENCES service_accounts(id),
  name               TEXT,
  permissions        TEXT,
  scopes_json        TEXT,
  token_hint         TEXT,
  status             TEXT,
  expires_at         TEXT,
  last_used_at       TEXT,
  created_at         TEXT,
  raw_json           TEXT,
  last_synced_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_keys_account ON api_keys(service_account_id);
```

### 3.3 `go_status_snapshots`

每次采集追加一条快照，既展示当前值，也能看额度消耗趋势。

```sql
CREATE TABLE IF NOT EXISTS go_status_snapshots (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at                INTEGER NOT NULL,

  subscriber_user_id         TEXT,
  product                    TEXT,
  renewal_product            TEXT,
  renewal_currency           TEXT,
  use_balance                INTEGER,
  cancel_at_period_end       INTEGER,
  renewal_stop_reason        TEXT,
  resumability               TEXT,
  renewal_pending            INTEGER,
  next_period_paid           INTEGER,

  access_starts_at           INTEGER,
  access_ends_at             INTEGER,

  five_hour_starts_at        INTEGER,
  five_hour_resets_at        INTEGER,
  five_hour_limit_microcents INTEGER,
  five_hour_used_microcents  INTEGER,

  week_starts_at             INTEGER,
  week_resets_at             INTEGER,
  week_limit_microcents      INTEGER,
  week_used_microcents       INTEGER,

  month_starts_at            INTEGER,
  month_resets_at            INTEGER,
  month_limit_microcents     INTEGER,
  month_used_microcents      INTEGER,

  upgrade_price_microcents   INTEGER,
  upgrade_currency           TEXT,

  raw_json                   TEXT
);

CREATE INDEX IF NOT EXISTS idx_go_captured ON go_status_snapshots(captured_at);
```

### 3.4 `sync_state`

```sql
CREATE TABLE IF NOT EXISTS sync_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);
```

关键 key：

| key | 含义 |
|---|---|
| `logs_covered_until` | 日志已完整覆盖到的时间点（epoch ms），增量与回填的基准 |
| `auth_status` | `ok` / `expired` / `unknown` |
| `auth_checked_at` | 最近一次 Cookie 校验时间 |
| `auth_expired_at` | Cookie 失效发现时间 |
| `backfill_job_id` | 当前回填任务 ID |
| `last_error` | 最近一次同步错误（脱敏） |
| `last_attempt_at` | 最近一次尝试同步时间（用于调度节流） |

### 3.5 `backfill_jobs`（回填任务，可断点续传）

```sql
CREATE TABLE IF NOT EXISTS backfill_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  status        TEXT NOT NULL,       -- pending | running | paused | done | failed
  reason        TEXT NOT NULL,       -- cookie_expired | downtime | manual | reconciliation
  gap_from      INTEGER NOT NULL,    -- 缺口起点（上次覆盖水位）
  gap_to        INTEGER NOT NULL,    -- 缺口终点（创建任务时的 now）
  cursor_from   INTEGER NOT NULL,    -- 当前已推进到的时间（从旧到新）
  pages_done    INTEGER NOT NULL DEFAULT 0,
  records_done  INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backfill_status ON backfill_jobs(status);
```

### 3.6 `data_gaps`（不可恢复缺口）

```sql
CREATE TABLE IF NOT EXISTS data_gaps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  gap_from     INTEGER NOT NULL,
  gap_to       INTEGER NOT NULL,
  reason       TEXT NOT NULL,        -- beyond_retention | upstream_missing | unknown
  recoverable  INTEGER NOT NULL,     -- 0/1
  created_at   INTEGER NOT NULL,
  recovered_at INTEGER
);
```

### 3.7 `sync_runs`（同步审计，可选）

```sql
CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mode        TEXT NOT NULL,         -- incremental | backfill | bootstrap | manual
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  pages       INTEGER DEFAULT 0,
  records     INTEGER DEFAULT 0,
  status      TEXT,                  -- success | failed | paused
  error       TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_started ON sync_runs(started_at);
```

### 3.8 可选：日聚合表

数据量大（例如几十万条）再加：

```sql
CREATE TABLE daily_usage (
  day            TEXT NOT NULL,     -- YYYY-MM-DD（按配置时区）
  account_id     TEXT,
  model          TEXT,
  requests       INTEGER,
  succeeded      INTEGER,
  failed         INTEGER,
  cost           REAL,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  cache_read     INTEGER,
  PRIMARY KEY (day, account_id, model)
);
```

初期直接用 SQL 实时聚合即可，SQLite 处理 30~90 天明细毫无压力。

---

## 4. 同步策略（Collector）

### 4.1 首次全量

1. `since = now - 30 天`（上游保留期）。
2. 调 `request-logs?since=...&until=now&limit=100`。
3. 取本页最早 `startedAt`，令 `until = 最早 startedAt - 1`，继续向过去翻页。
4. 直到返回空、或本页数量 `< limit`、或 `until <= since`。
5. 每页立即写库（`INSERT ... ON CONFLICT(id) DO UPDATE`），支持断点续传。

### 4.2 固定轮询：始终与远端保持同步

**不做“没人访问就降频”。** 只要 Cookie 有效，日志就按固定间隔持续同步，页面是否打开不影响同步；页面只读 SQLite，不直接请求远端。

| 任务 | 间隔 | 说明 |
|---|---|---|
| `request-logs` | **5 分钟**（可配 1~5 分钟） | 主力任务，始终运行 |
| `go/status` | 5 分钟 | 额度看板与续费状态 |
| `service-accounts` | 30 分钟 | 账号改名、Key 新增/禁用 |

同步延迟：

```
页面看到的数据最多比远端晚 5 分钟（轮询间隔 + 一次请求耗时）
```

如果要求更实时，把 `SYNC_LOGS_MS` 调到 `60000`（1 分钟一次）即可；当前每小时约 一百多条，1 分钟通常只有 2~3 条，仍然是一页请求。

实现方式：

1. 用**数据覆盖水位** `logs_covered_until` 记录“已经完整同步到哪个时间点”，而不是“上次运行时间”。所有增量都从水位往后补，天然避免空档。
2. 调度器每 15 秒 tick 一次，到点就同步，不关心有没有页面访问：
   ```
   if (now - lastAttemptAt >= SYNC_LOGS_MS) syncTick()
   ```
3. 每次同步：`since = logs_covered_until - 5 分钟`，`until = now`，翻页直到覆盖 `since`；成功后 `logs_covered_until = now`。
4. 如果 `now - logs_covered_until > 90 分钟`（休眠、断网、Cookie 过期等），不再走普通增量，而是**创建回填任务**（见 4.5），从水位开始补齐。
5. 页面打开时：直接展示库内数据；如果距离上次覆盖超过一个轮询间隔，后台补一次并通知前端刷新。**页面访问只是触发一次额外检查，不决定是否持续同步。**

伪代码：

```ts
setInterval(async () => {
  if (syncLock) return;                         // 单飞，防重入
  if (Date.now() - lastAttemptAt < SYNC_LOGS_MS) return;

  const covered = getCoveredUntil();            // logs_covered_until
  if (!covered) return bootstrap(30 * 864e5);   // 冷启动回溯 30 天

  const gap = Date.now() - covered;
  if (gap > 90 * 60_000) return runBackfill(covered, Date.now());

  return syncRange(covered - 5 * 60_000, Date.now());
}, 15_000);

async function syncRange(since, until) {
  if (syncLock) return;
  syncLock = true;
  try {
    let cursor = until;
    while (true) {
      const page = await api.requestLogs({ since, until: cursor, limit: 100, category: 'inference' });
      if (!page.items.length) break;
      upsertLogs(page.items);                   // ON CONFLICT(id) DO UPDATE
      const earliest = Math.min(...page.items.map(i => i.startedAt));
      if (page.items.length < 100 || earliest <= since) break;
      cursor = earliest - 1;
      await sleep(300);                         // 翻页间隔
    }
    setCoveredUntil(until);
  } finally {
    syncLock = false;
  }
}
```

> 为什么不写 `limit=10000`：服务端硬上限是 100，101 就会 400。当前 1 小时约 一百多条，翻一两页即可；每次多花约 300ms，完全可以接受。单页越大反而更容易超时和触发限流。

### 4.3 采集频率汇总

| 任务 | 间隔 | 是否受页面访问影响 |
|---|---|---|
| `request-logs` | 5 分钟（可调到 1 分钟） | **否，始终运行** |
| `go/status` | 5 分钟 | 否 |
| `service-accounts` | 30 分钟 | 否 |

任何时刻点击“立即同步”都会立刻执行一次日志同步（若 Cookie 已过期则只提示，不重试）。

### 4.4 Cookie 过期：检测、暂停、恢复

Cookie 过期是这套系统最主要的失效原因，必须当成一等公民处理。

**检测信号：**

- HTTP `401` / `403`，且响应体是登录页 HTML 或认证错误 JSON；
- 请求被 302 重定向到 `/login`、`/auth/*`（用 `redirect: 'manual'` 检测）；
- 响应 `content-type: text/html`，但接口期望 JSON；
- 连续多次请求失败，且错误码属于认证类。

**状态机：**

```
unknown ──验证成功──> ok
ok ──401/403/登录页──> expired
expired ──更新 Cookie + 验证成功──> ok
expired ──更新 Cookie + 验证失败──> expired
```

- 进入 `expired` 后：**停止定时同步**，不要每 5 分钟撞一次接口；记录 `auth_expired_at` 和当时的 `logs_covered_until`。
- 前端顶部红色横幅：显示“登录已过期，数据停在 X 时间，请更新 Cookie 后回填”，并提供回填入口。
- 可选：企业微信/钉钉 Webhook 通知。
- 页面打开时如果处于 `expired`：只展示旧数据 + 横幅，不触发同步。

**Cookie 的存放与更新：**

- 存放：`data/secrets/cookie.txt`（Windows ACL 限制为当前用户）或 `.env`，**绝不入 Git、绝不下发前端**。
- 更新方式（二选一）：
  1. CLI：`npm run auth:set -- --cookie "..."`，写入文件并立即校验；
  2. 本机设置页粘贴 Cookie（仅监听 `127.0.0.1`，带 CSRF token）。
- 服务端按文件 mtime 热加载 Cookie，**不需要重启**。
- 校验方式：调用一个轻量接口（`/console/api/go/status` 或 `request-logs?limit=1`），返回 200 才认为恢复正常。
- 校验成功后：`auth_status = ok`，清空错误，**自动创建回填任务**（见 4.5）。

**重试策略：**

- 认证错误不重试（重试也没用），直接暂停并告警。
- 429 / 5xx 才做指数退避（1s、2s、4s，最多 3 次）。
- 恢复后先做一次增量探针，确认 Cookie 有效再启动大批量回填。

### 4.5 Cookie 过期后的数据回填

上游日志只保留 **30 天**，所以：

- 断档 ≤ 29 天：可以完整回填；
- 断档 > 29 天：超出保留期的部分永久丢失，只能记录缺口。

**回填算法（按时间从旧到新分块）：**

1. 计算缺口：`gap_from = logs_covered_until`，`gap_to = now`。
2. 计算可回填起点：
   ```
   earliest = now - 29 天（留 1 天安全边际）
   effective_from = max(gap_from, earliest)
   if (gap_from < earliest) 记录 data_gap(gap_from, earliest, 'beyond_retention', 不可恢复)
   ```
3. 按 **6 小时一块**（约 700~800 条，8 页左右）从 `effective_from` 向 `gap_to` 推进：
   - 每块窗口 `[chunkStart, chunkEnd]` 内用 `since/until` 翻页；
   - 每一页立即 upsert，并更新任务游标；
   - 每页间隔 300ms，每块结束让出事件循环。
4. 为什么**从旧到新**：靠近 30 天保留边界的数据最容易被上游清理，先抢救最老的。
5. 任务持久化在 `backfill_jobs` 表：`status / gap_from / gap_to / cursor_from / cursor_to / pages_done / records_done`。进程重启后从游标继续，不会从头再来。
6. 回填期间如果 Cookie 再次过期：任务置为 `paused`，保留游标；更新 Cookie 后继续。
7. 全部完成后：`logs_covered_until = gap_to`，写入 `sync_runs` 审计记录，前端显示“回填完成，共 X 条”。
8. 回填过程中新产生的数据：任务完成后由正常增量从新水位继续覆盖。

**量级估算：**

- 每天约 数千条，30 天约 10 万条以内，按 100 条/页近千页；
- 每页约 0.5~1 秒（含 300ms 间隔），全量回填约 **15~25 分钟**；
- 可限制单次 tick 最多处理 100 页，然后下一 tick 继续，避免长时间占用。

**回填触发时机：**

- 启动时发现 `now - logs_covered_until > 90 分钟`；
- Cookie 从 `expired` 恢复为 `ok`；
- 手动点击“立即回填”或 `POST /api/sync/backfill`；
- 每日对账发现 `SUM(cost)` 明显低于 `go/status` 的月用量时，提示可能存在漏采。

### 4.6 健壮性

- **限流**：请求间隔 ≥ 300ms；429/5xx 指数退避（1s、2s、4s，最多 3 次）。
- **Cookie 失效**：遇到 401/403 或返回 HTML 登录页时，停止本轮、写入 `last_error`，前端顶部红色横幅提示“请更新 Cookie”。
- **单实例写锁**：用 `sync_state` 的租约字段避免重复调度。
- **时区**：数据库统一存 UTC epoch ms；展示与“按天分组”时按配置时区（默认 `Asia/Shanghai`）换算。
- **自身噪声**：采集器调用 `/request-logs` 会产生 `category=api` 记录。默认查询 `category=inference`；API 日志单独一个页签，或直接排除路径 `/console/api/request-logs`。

### 4.7 对账

每日用 `go/status` 的 `month_used` 与 `SUM(request_logs.cost)` 对比，偏差超过阈值就在页面提示（用于发现漏采）。

---

## 5. 后端 API 设计

统一前缀 `/api`，全部只读（除手动同步）。

### 5.1 元数据

```
GET /api/meta
→ {
  "accounts": [{ "id", "name" }],
  "models": ["deepseek-v4.1-flash", "..."],
  "dateRange": { "min": 1792..., "max": 1792... },
  "lastSyncAt": 1792...
}
```

### 5.2 汇总卡片

```
GET /api/stats/summary
  ?from=&to=&account=&model=&category=inference&outcome=&q=
→ {
  "requests": 1234,
  "succeeded": 1200,
  "failed": 34,
  "successRate": 0.9724,
  "cost": 12.3456,
  "inputTokens": ...,
  "outputTokens": ...,
  "reasoningTokens": ...,
  "cacheReadTokens": ...,
  "cacheWriteTokens": ...,
  "cacheHitRate": 0.83,
  "avgDurationMs": 2100,
  "p95DurationMs": 5200,
  "avgTtftMs": 900
}
```

口径：

- `successRate = succeeded / requests`
- `cacheHitRate = cacheRead / (inputTokens + cacheRead)`（在页面标注口径）
- `p95` 用 SQL 窗口或应用层计算

### 5.3 时间序列

```
GET /api/stats/timeseries
  ?from=&to=&bucket=hour|day&groupBy=account|model|none
→ {
  "buckets": ["2026-10-19", ...],
  "series": [{ "name": "张三", "values": [0.1, ...] }]
}
```

### 5.4 分组排行

```
GET /api/stats/breakdown
  ?from=&to=&by=account|account_model|model|app|protocol|outcome|status
→ [{ "key", "label", "model?", "requests", "cost", "tokens", "successRate" }]
```

### 5.5 明细查询（服务端分页）

```
GET /api/logs
  ?from=&to=
  &account=svcacct_xxx&account=svcacct_yyy
  &model=deepseek-v4.1-flash
  &category=inference
  &outcome=failed
  &status=403
  &q=关键词                # 搜 model / session / error / path
  &page=1&pageSize=50
  &sort=started_at&order=desc
→ {
  "items": [...],
  "total": 1234,
  "page": 1,
  "pageSize": 50,
  "pageCount": 25
}
```

### 5.6 额度状态

```
GET /api/status/latest
GET /api/status/history?from=&to=
```

### 5.7 账号与 Key

```
GET /api/accounts          # 账号 + Key + 近 24h 用量
GET /api/accounts/:id/usage?from=&to=&bucket=day
```

### 5.8 导出、同步与认证

```
GET  /api/export.csv?<与 /api/logs 相同的筛选参数>
POST /api/sync                    # 手动触发一次增量
POST /api/sync/backfill           # 手动创建回填任务（可选 from/to）
GET  /api/backfill/current        # 当前回填进度
GET  /api/backfill/history        # 历史回填任务
GET  /api/auth/status             # Cookie 状态、最后校验时间
POST /api/auth/cookie             # 仅 127.0.0.1，提交新 Cookie 并校验
GET  /api/health                  # 调度状态、覆盖水位、缺口、最后错误
GET  /api/gaps                    # 不可恢复的数据缺口列表
```

`GET /api/health` 返回示例：

```json
{
  "authStatus": "expired",
  "authExpiredAt": 1792381200000,
  "logsCoveredUntil": 1792377600000,
  "gapMinutes": 182,
  "lastSyncAt": 1792377700000,
  "lastError": "401 unauthorized",
  "backfill": {
    "id": 3,
    "status": "paused",
    "gapFrom": 1792377600000,
    "gapTo": 1792390000000,
    "cursorFrom": 1792380000000,
    "pagesDone": 120,
    "recordsDone": 11800
  }
}
```

---

## 6. 前端页面设计

### 6.1 布局

左侧导航：

1. **仪表盘**
2. **请求明细**
3. **额度状态**
4. **账号与 Key**
5. **设置 / 同步状态**

顶部全局筛选条（所有页面共享，写入 URL query，可分享/刷新保留）：

- 时间：今天 / 近 24h / 近 7 天 / 近 30 天 / 自定义
- 账号（多选，显示中文名）
- 模型（多选）
- 类别：推理 / API / 全部
- 结果：成功 / 失败
- 关键词
- 自动刷新（30s / 1m / 关闭）

**全局状态横幅**（所有页面顶部，按状态显示）：

- 绿色：同步正常，显示“已覆盖至 HH:mm”
- 黄色：`now - logs_covered_until > 30 分钟`，显示“数据可能延迟”
- 红色：Cookie 过期，显示“登录已过期，数据停在 HH:mm”，附“更新 Cookie”和“立即回填”按钮
- 回填中：显示进度条（已处理页数 / 记录数 / 当前时间点），可暂停/继续

### 6.2 仪表盘

- 卡片：总成本、请求数、成功率、平均 TTFT、缓存命中率、Token 总量
- 折线图：成本趋势（按天/小时，可按账号或模型分组对比，不堆叠）
- 柱状图：Top 模型 / Top 账号成本排行
- 环形图：账号用量占比（金额单环 + Token 嵌套双环，内环账号、外环模型）
- 失败 Top：错误码 / 状态码分布
- 小表格：最近 10 条请求

### 6.3 请求明细

- 服务端分页 + 排序
- 列：时间、账号、模型、类别、结果、状态码、耗时、TTFT、输入/输出/推理 Token、缓存读、成本、Session
- 行点击打开右侧抽屉：attempts、请求头、错误信息、原始 JSON
- 一键导出当前筛选结果为 CSV
- 失败行高亮；`403/429` 等状态码打标签

### 6.4 额度状态

- 三个进度条：5 小时 / 周 / 月（已用 / 上限 / 百分比）
- 重置倒计时
- 续费状态警示：`cancelAtPeriodEnd=true`、`payment_method_removed` 时显示醒目提示
- 额度消耗曲线：`go_status_snapshots` 的 used 随时间变化

### 6.5 账号与 Key

- 账号名、创建时间、IP 白名单
- Key 列表：名称、权限、状态、最后使用、脱敏 tokenHint
- 每个账号的近 7 天成本 / 请求数

### 6.6 设置 / 同步状态

- Cookie 状态：`ok / expired`、最后校验时间、失效发现时间
- 更新 Cookie：粘贴输入框（仅本机可用）+ “校验并保存”按钮；保存成功后自动提示“是否立即回填”
- 数据覆盖：`logs_covered_until`、当前缺口时长、最后成功同步时间
- 回填任务：
  - 当前任务进度条、已处理页数/记录数、当前处理到的时间
  - 开始 / 暂停 / 继续 / 重试按钮
  - 历史任务列表（`sync_runs`、`backfill_jobs`）
- 数据缺口：不可恢复的区间（超出 30 天保留期）用红色标出，并说明原因
- 调度状态：轮询间隔、下次同步倒计时、最近一次同步结果、当前同步延迟（`now - logs_covered_until`）

---

## 7. 项目结构

```
opencode-usage/
├─ package.json
├─ tsconfig.json
├─ .env.example              # ORG_ID / PORT / TZ / 轮询参数
├─ data/
│  ├─ usage.db
│  └─ secrets/
│     └─ cookie.txt          # 仅当前用户可读，gitignore
├─ src/
│  ├─ server.ts              # Fastify 启动
│  ├─ config.ts
│  ├─ db/
│  │  ├─ index.ts            # 连接、PRAGMA、迁移
│  │  └─ schema.sql
│  ├─ opencode/
│  │  ├─ client.ts           # fetch 封装、重试、认证错误识别
│  │  ├─ logs.ts             # until 翻页
│  │  ├─ accounts.ts
│  │  └─ status.ts
│  ├─ sync/
│  │  ├─ scheduler.ts        # 固定间隔轮询
│  │  ├─ sync.ts             # 增量同步
│  │  ├─ backfill.ts         # 分块回填 + 断点续传
│  │  └─ auth.ts             # Cookie 读取、热加载、校验
│  ├─ routes/
│  │  ├─ stats.ts
│  │  ├─ logs.ts
│  │  ├─ status.ts
│  │  ├─ accounts.ts
│  │  ├─ sync.ts
│  │  ├─ auth.ts
│  │  └─ export.ts
│  └─ scripts/
│     ├─ sync-once.ts        # CLI 手动补数据
│     └─ auth-set.ts         # npm run auth:set -- --cookie "..."
├─ web/
│  ├─ vite.config.ts
│  └─ src/
│     ├─ App.vue
│     ├─ api.ts
│     ├─ stores/filters.ts
│     ├─ views/Dashboard.vue
│     ├─ views/Logs.vue
│     ├─ views/Status.vue
│     ├─ views/Accounts.vue
│     └─ views/Settings.vue
└─ docs/
   └─ opencode-usage-design.md
```

---

## 8. 配置与安全

`.env`（不要提交到 Git）：

```dotenv
OPENCODE_BASE_URL=https://opencode.ai
OPENCODE_ORG_ID=wrk_你的工作区ID
OPENCODE_COOKIE_FILE=./data/secrets/cookie.txt
PORT=8787
TZ_DISPLAY=Asia/Shanghai

# 固定轮询：始终与远端同步（不受页面访问影响）
SYNC_TICK_MS=15000             # 调度器检查间隔
SYNC_LOGS_MS=300000            # 日志同步间隔：5 分钟；想更实时可改 60000
SYNC_STATUS_MS=300000          # go/status 间隔
SYNC_ACCOUNTS_MS=1800000       # 账号/Key 间隔
SYNC_OVERLAP_MS=300000         # 每次回看 5 分钟，形成重叠窗口
SYNC_PAGE_LIMIT=100            # 服务端硬上限，禁止调大
SYNC_PAGE_DELAY_MS=300         # 翻页间隔，避免触发限流

# 缺口与回填
GAP_THRESHOLD_MS=5400000       # 超过 90 分钟未覆盖 → 触发回填
BACKFILL_CHUNK_MS=21600000     # 6 小时一块
BACKFILL_MAX_PAGES_PER_TICK=100
BACKFILL_SAFETY_DAYS=1         # 30 天保留期留 1 天安全边际
```

安全要求：

- Cookie 只存在 `data/secrets/cookie.txt`（或系统凭据管理器），**绝不下发到浏览器、绝不入 Git**。
- 服务默认绑定 `127.0.0.1`；如需局域网访问，加 Basic Auth 或反向代理鉴权。
- 不记录 Cookie 到日志；错误信息里做脱敏。
- 内部接口可能随时变更，前端只依赖自己的 `/api`，上游变化只改 `src/opencode/*`。
- 上游日志保留 30 天，本地可按需长期保留。

---

## 9. 实施计划

| 阶段 | 内容 | 产出 |
|---|---|---|
| M1 | 脚手架、配置、SQLite 建表与迁移 | 能启动、能建库 |
| M2 | OpenCode 客户端 + 三个采集器 + CLI 同步 | `npm run sync` 能导入 30 天数据 |
| M3 | 统计/筛选/分页/导出 API | 用 curl 能跑通所有接口 |
| M4 | 仪表盘 + 明细页 + 额度页 | 浏览器可用 |
| M5 | Cookie 状态机、热加载、过期横幅、CLI 更新 | Cookie 失效可发现、可恢复 |
| M6 | 回填任务（分块、断点续传、缺口记录） | 断档 29 天内可自动补齐 |
| M7 | 自动调度、健康检查、部署 | 后台常驻 |

---

## 10. 风险与对策

| 风险 | 对策 |
|---|---|
| 内部接口变更 | 隔离在 `opencode/` 层；加契约测试（用保存的响应样本） |
| Cookie 过期 | 401/403 检测 + 暂停调度 + 页面横幅 + 更新后自动回填 |
| 断档超过 30 天 | 只能回填最近 29 天；更早写入 `data_gaps` 并标红 |
| 回填中断 | 任务游标持久化，重启后从断点继续 |
| 回填触发限流 | 300ms/页、6 小时分块、单 tick 最多 100 页、指数退避 |
| 单页最多 100 条 | `until` 向过去翻页，已实测可行 |
| 流式记录晚到 | upsert 覆盖；每次回看 5 分钟重叠窗口，不会漏掉晚到记录 |
| API 日志污染统计 | 默认 `category=inference`，API 单独展示 |
| 时区导致“今天”不准 | 统一 UTC 存储，按配置时区聚合 |
| 上游 30 天保留 | 定时同步 + 本地长期留存 |
| 成本口径差异 | 每日用 `go/status.month_used` 对账 |
