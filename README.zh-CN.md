# OpenCode 用量面板

![License](https://img.shields.io/badge/license-MIT-blue) ![Node](https://img.shields.io/badge/node-%E2%89%A524-green) ![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey)

后台定时同步 OpenCode Console 的请求日志、服务账号与 Go 订阅额度到本地 SQLite，并提供一个可统计、筛选、导出的 Web 页面。

> 完整使用说明见 **[docs/使用手册.md](docs/使用手册.md)**；设计方案见 [docs/opencode-usage-design.md](docs/opencode-usage-design.md)。

## 快速开始

```powershell
npm install
npm start
```

打开 http://127.0.0.1:8787

首次启动会自动回溯最近 29 天的日志（上游只保留 30 天）。控制台会打印同步进度，页面上「设置」里能看到回填任务进度。

## 页面功能

- **仪表盘**：总成本、成功率、Token、缓存命中、TTFT、P95 卡片；成本趋势（按账号/模型）、账号占比（金额 / Token 双环 + 分层明细）、模型排行、失败分布。
- **图表时间范围**：仪表盘顶部有快捷筛选 `今天 / 昨天 / 最近 7 天 / 最近 30 天 / 指定日期`（指定日期可选具体某一天）。单天自动按小时聚合，7 天/30 天自动按天聚合。
- **全局筛选**（顶部）：时间（今天、昨天、最近 24 小时、最近 7 天、最近 30 天、指定日期、自定义区间）、账号多选、模型、类别（推理/API/全部）、结果、关键词；筛选条件作用于仪表盘、请求明细、导出。
- **统计口径**：默认只统计**成功**请求（与 Console 服务账号页一致），「结果」可切换成功/失败/拒绝/取消/全部；`Token 总量 = 输入 + 输出 + 推理 + 缓存读 + 缓存写`，因此缓存读会算进总量。
- **请求明细**：服务端分页排序，点击行看 attempts 与原始 JSON，支持导出 CSV。
- **额度状态**：5 小时/周/月额度进度、重置时间、续费警示、额度消耗曲线。
- **账号与 Key**：账号、Key 状态与近 7 天用量。
- **姓名脱敏**：人员姓名默认只显示第一个字，其余用 `*` 代替（张三 → 钟\*\*），页面、接口、CSV 导出统一处理；`.env` 里 `MASK_NAMES=false` 可关闭。
- **主题与配色**：明暗主题切换（防闪烁），内置多套图表配色方案，支持自定义并持久化到本地。

## 登录（页面保护）

页面和所有 API 默认启用 **HTTP Basic Auth**，打开时会弹出浏览器自带的账号密码框。

在 `.env` 中配置：

```dotenv
AUTH_ENABLED=true
AUTH_USER=admin
AUTH_PASSWORD=你的密码
```

- 如果不设置 `AUTH_USER` / `AUTH_PASSWORD`，启动时会自动生成一组随机账号密码，写入 `data/secrets/auth.json` 并打印在启动日志里。
- 想彻底关闭登录：`AUTH_ENABLED=false`（不建议在可被他人访问的网络中使用）。
- 退出登录：访问 http://127.0.0.1:8787/logout ，再刷新即可重新输入。
- 修改账号密码后需要重启服务。

### 对外网/局域网开放

默认只监听 `127.0.0.1`（仅本机可访问）。如果确实需要让局域网其他机器访问：

```dotenv
HOST=0.0.0.0
```

**注意**：Basic Auth 的用户名密码在 HTTP 下是明文 Base64 传输，可能被同一网络里的人抓包。服务内置 HTTPS 支持：

```dotenv
TLS_CERT_FILE=./data/secrets/cert.pem
TLS_KEY_FILE=./data/secrets/key.pem
```

证书和私钥必须同时配置（PEM 格式），只填一个会拒绝启动；未启用 TLS 时监听非本机地址也会拒绝启动（确需明文暴露才设 `ALLOW_INSECURE_REMOTE=true`，不推荐）。也可以放在 Caddy/Nginx 等 HTTPS 反向代理后面，或者干脆保持 `127.0.0.1` 只在本机用。

## 配置 Cookie

Cookie 放在 `data/secrets/cookie.txt`（已在 `.gitignore` 中），文件变化后服务端会**热加载，无需重启**。

**推荐做法：直接粘贴 cURL 命令，程序自动解析。**

获取方式：F12 → Network → 任选一个 `https://opencode.ai/console/api/...` 请求 → 右键 **Copy as cURL**，然后：

1. 打开页面「设置」→「更新 Cookie」，把整段内容粘贴进文本框；
2. 先点「解析预览」确认识别结果（会显示来源、字段名和脱敏后的值）；
3. 再点「校验并保存」，校验通过会自动创建回填任务。

支持这些粘贴内容：

| 粘贴内容 | 是否支持 |
|---|---|
| 完整 curl 命令（bash `\` 或 cmd `^` 续行、`-b` 或 `-H 'cookie: ...'`） | ✅ |
| DevTools「Copy request headers」整段请求头 | ✅ |
| 单独一行 `Cookie: a=b; c=d` | ✅ |
| 直接就是 `a=b; c=d` | ✅ |
| 只粘贴请求 URL | ❌（会提示没有 Cookie） |

其它更新方式：

```powershell
# 直接传 curl 或 cookie 字符串
npm run auth:set -- --cookie "__Host-console_session=...; oc_locale=zh"

# 把复制的内容存成文件后管道传入（推荐，避免引号问题）
Get-Content curl.txt -Raw | npm run auth:set
```

## 同步策略

| 任务 | 间隔 |
|---|---|
| 请求日志 | 5 分钟（`SYNC_LOGS_MS`，可改成 60000 即 1 分钟） |
| Go 额度状态 | 5 分钟 |
| 服务账号 / Key | 30 分钟 |

- 始终运行，与页面是否打开无关；页面只读本地数据库。
- 用 `logs_covered_until`（覆盖水位）记录同步进度，每次从水位往后补 5 分钟重叠窗口。
- 单页硬上限 100 条，通过 `until` 向过去翻页；`limit` 写大（如 10000）会返回 400。
- 缺口超过 90 分钟（休眠、断网、Cookie 失效）会自动创建回填任务：从旧到新按 6 小时分块、断点续传。

## 接口

| 接口 | 说明 |
|---|---|
| `/api/meta` | 页面初始化元数据（账号、模型列表、数据范围、时区、配色默认值） |
| `/api/color-settings`（GET / PUT） | 图表配色设置的读取与保存 |
| `/api/stats/summary` | 汇总（成本、请求数、成功率、Token、缓存命中、耗时） |
| `/api/stats/timeseries` | 时间序列，`bucket=hour\|day`，`groupBy=account\|model\|none` |
| `/api/stats/breakdown` | 分组排行，`by=account\|account_model\|model\|app\|protocol\|outcome\|status` |
| `/api/logs` | 明细，服务端分页与排序 |
| `/api/logs/:id` | 单条详情（含 attempts / 原始 JSON） |
| `/api/accounts` | 账号、Key、近 7 天用量 |
| `/api/status/latest`、`/api/status/history` | 额度状态与历史 |
| `/api/health` | 认证状态、覆盖水位、缺口、回填进度 |
| `/api/backfill/current`、`/api/backfill/history`、`/api/gaps` | 回填任务与数据缺口 |
| `/api/sync-runs` | 最近同步任务记录 |
| `/api/auth/status`、`POST /api/auth/parse`、`POST /api/auth/cookie` | Cookie 状态 / 粘贴内容解析预览（不保存）/ 更新（仅本机） |
| `POST /api/status/refresh` | 立即刷新额度状态与服务账号 |
| `POST /api/sync`、`POST /api/sync/backfill` | 手动同步 / 回填 |
| `/api/status-snapshot` | 最新一条 Go 额度快照 |
| `/api/export.csv` | 按当前筛选导出 CSV |

> 所有 `POST` / `PUT` 写操作需要请求头 `x-opencode-usage: 1`，且跨站 `Origin` 会被拒绝；页面操作会自动带上，自己用 curl 调用时要手动加。对外暴露时请启用 `TLS_CERT_FILE` / `TLS_KEY_FILE` 或放在 HTTPS 反向代理后。

筛选参数：`from`、`to`（epoch ms）、`account`（可重复）、`model`（可重复）、`category=inference|api|all`、`outcome=succeeded|failed|rejected|cancelled|all`（不传默认 `succeeded`）、`status`、`q`、`page`、`pageSize`、`sort`、`order`。

## 目录

```
src/
  config.js            配置（读取 .env）
  auth.js              页面登录（HTTP Basic Auth）
  rate-limit.js        登录失败 / 写请求限流
  color-*.js           图表配色默认值与用户设置持久化
  db/                  SQLite（node:sqlite）与建表
  opencode/            Console 接口客户端、Cookie 管理
  sync/                认证状态机、同步引擎、回填
  routes/api.js        REST API
  server.js            Fastify + 静态页面 + 安全头 + TLS
  scripts/             sync-once / auth-set
web/                   前端（Vue 3 + ECharts，无需构建）
data/usage.db          SQLite 数据
data/secrets/cookie.txt
```

## 说明

- 使用 Node 24 内置的 `node:sqlite`，没有原生编译依赖。
- 前端为免构建方案，Vue / ECharts 从 `node_modules` 复制到 `web/vendor`。
- 服务默认只监听 `127.0.0.1`。
