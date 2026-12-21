# AGENTS.md — OpenCode 用量面板

OpenCode Console 用量统计面板：后台定时同步请求日志、服务账号与 Go 订阅额度到本地 SQLite，提供可筛选/导出的 Web 页面。全局使用中文（注释、日志、UI 文案、提交信息）。

## 常用命令

```powershell
npm install        # postinstall 会把 vue/echarts 从 node_modules 复制到 web/vendor
npm start          # 启动服务 http://127.0.0.1:8787
npm run dev        # --watch 热重启
npm run sync       # 单次同步（src/scripts/sync-once.js）
npm run auth:set   # 更新 Cookie（支持管道传入 curl 命令）
npm run vendor     # 手动重新复制前端 vendor 文件
```

没有测试/lint/typecheck。改动后通过 `npm start` 启动并访问页面/接口验证；调用写接口（POST/PUT）必须加请求头 `x-opencode-usage: 1`，否则 403。

## 技术约束

- Node 24+，数据库用内置 `node:sqlite`（DatabaseSync），无原生编译依赖；ESM（`"type": "module"`），导入要带 `.js` 后缀。
- 后端唯一生产依赖是 fastify；日志统一用 `src/config.js` 的 `log()`，不要用裸 `console.log`。
- 前端**免构建**：Vue 3 + ECharts 直接从 `web/vendor/` 引入。`web/vendor/` 是生成物（gitignored），不要手改；改完 package.json 依赖后跑 `npm run vendor`。
- `.gitattributes` 强制 LF（`*.cmd` 除外）。

## 目录与分层

- `src/config.js` — 唯一的 .env 加载点 + `config` 对象。新增配置项先加这里，并同步到 `.env.example`。
- `src/db/` — `schema.sql` 启动时全量执行（幂等建表）；用 `all/get/run/transaction` 辅助函数，`sync_state` 表 KV 用 `getState/setState`。
- `src/opencode/` — 上游 Console 客户端与 Cookie 解析（`data/secrets/cookie.txt` 热加载）。
- `src/sync/engine.js` — 同步调度、水位（`logs_covered_until`）、缺口回填状态机。
- `src/routes/api.js` — 全部 REST API，筛选逻辑集中在 `buildFilter()`。
- `src/server.js` — Fastify 启动、Basic Auth、限流、CSP 等安全头、静态文件服务（含路径穿越防护）。
- `web/` — 前端单页（`app.js` 约 1300 行 + `index.html` + `styles.css` + `theme-boot.js` 主题防闪烁）。
- `data/` — SQLite 与密钥（gitignored）；`data/secrets/` 里是 Cookie、auth.json、TLS 证书，**绝不提交**。

## 业务规则（改统计/API 时容易踩坑）

- 统计口径默认只算**成功**请求（`outcome=succeeded`），与 Console 服务账号页一致；「结果」筛选可切换。
- `Token 总量 = 输入 + 输出 + 推理 + 缓存读 + 缓存写`，缓存读计入总量。
- 成本单位是微分（microcents），`MICROCENTS_PER_USD = 1e8`（见 `src/routes/api.js`）。
- 姓名/敏感值脱敏（`MASK_NAMES`，默认开）：页面、接口、CSV 导出三处统一处理，新增字段要保持一致（见 `src/opencode/cookie.js` 的 `mask*` 系列函数）。
- 上游限制：翻页 `limit` 硬上限 100（写大返回 400），日志只保留 30 天；同步用 5 分钟重叠窗口 + 水位续传，缺口 >90 分钟自动建回填任务。
- 时间筛选用 epoch ms（`from`/`to`），时区通过 `TZ_OFFSET_MINUTES` 注入 SQLite（`sqliteTzModifier`），前端默认 +480。
- 安全默认值：只监听 127.0.0.1；非回环地址必须配 TLS 或 `ALLOW_INSECURE_REMOTE=true`，否则启动直接抛错——不要放松这些检查。

## 图表与主题约定

- ECharts 主题（明/暗）与配色方案（`web/app.js` 的 `CHART_THEMES`）有统一配置，提示框用 HTML 渲染；新增图表复用现有主题/配色机制，颜色设置持久化在 `data/color-defaults.json`（`src/color-defaults.js`、`src/color-settings.js`）。

## 仓库与发布（双远程双分支）

- `origin` = 云效 Codeup（私有版，分支 `master`）；`github` = GitHub `huawuliushang/opencode-usage-dashboard`（开源版，分支 `public` → 推送为 `main`）。
- 日常在 `master` 开发；发布开源版时：`git checkout public && git merge master && git checkout master && git push github public:main`。
- 分支差异刻意保持最小：英文 `README.md` 与 `LICENSE` 只在 `public` 分支；`README.zh-CN.md` 两个分支共用（**不要**在 master 上改英文 README，也不要在 public 上改中文文档，避免合并冲突）。
- 用户提交信息、文档默认中文。
- 提交邮箱必须用 GitHub noreply（`86417202+huawuliushang@users.noreply.github.com`，已配置在仓库本地 git config），不要改回个人邮箱。
- 示例数据一律用虚构占位（姓名用张三），不得出现真实姓名、workspace ID、邮箱、本机路径等个人信息；涉及隐私的内容改动后要连 git 历史一起清洗（filter-branch + 强推两远程 + 清 refs/original 与 reflog）。

## 参考文档

- `docs/使用手册.md` — 完整使用说明（改功能后记得同步更新 README.zh-CN.md/手册）。
- `docs/opencode-usage-design.md` — 设计方案（数据模型、同步策略细节）。
