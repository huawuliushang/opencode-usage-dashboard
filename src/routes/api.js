import { config } from '../config.js';
import { readColorDefaults } from '../color-defaults.js';
import { readColorSettings, writeColorSettings } from '../color-settings.js';
import { all, get, run, setState } from '../db/index.js';
import { cookieMeta, extractCookie, isValidCookie, maskCookie, maskValue, writeCookie } from '../opencode/cookie.js';
import { validateAuth } from '../opencode/client.js';
import {
  createBackfillJob,
  getActiveBackfill,
  getHealth,
  logsTick,
  planBackfill,
  syncNow,
  syncStatus,
  statusTick,
  accountsTick,
} from '../sync/engine.js';

const MICROCENTS_PER_USD = 1e8;

// ---------------------------------------------------------------------------
// 查询条件
// ---------------------------------------------------------------------------

function toArray(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value.filter(Boolean) : [value];
}

function buildFilter(query, { defaultCategory = 'inference', defaultOutcome = 'succeeded' } = {}) {
  const now = Date.now();
  const fromRaw = Number(query.from);
  const toRaw = Number(query.to);
  const to = Number.isFinite(toRaw) && toRaw > 0 ? toRaw : now;
  let from = Number.isFinite(fromRaw) && fromRaw > 0 ? fromRaw : now - 7 * 86_400_000;
  const maxRangeMs = 400 * 86_400_000;
  if (to - from > maxRangeMs) from = to - maxRangeMs;

  const where = ['l.started_at >= ?', 'l.started_at <= ?'];
  const params = [from, to];

  const category = query.category === undefined || query.category === '' ? defaultCategory : query.category;
  if (category && category !== 'all') {
    where.push('l.category = ?');
    params.push(category);
  }

  const accounts = toArray(query.account);
  if (accounts.length) {
    where.push(`l.service_account_id IN (${accounts.map(() => '?').join(', ')})`);
    params.push(...accounts);
  }

  const models = toArray(query.model);
  if (models.length) {
    where.push(`l.model IN (${models.map(() => '?').join(', ')})`);
    params.push(...models);
  }

  const outcome =
    query.outcome === undefined || query.outcome === '' ? defaultOutcome : query.outcome;
  if (outcome && outcome !== 'all') {
    where.push('l.outcome = ?');
    params.push(outcome);
  }
  if (query.app) {
    where.push('l.app = ?');
    params.push(query.app);
  }
  if (query.status) {
    where.push('l.status_code = ?');
    params.push(Number(query.status));
  }
  if (query.q) {
    const like = `%${String(query.q).trim()}%`;
    where.push(
      '(l.model LIKE ? OR l.session_id LIKE ? OR l.error_message LIKE ? OR l.error_code LIKE ? OR l.path LIKE ? OR CAST(l.status_code AS TEXT) LIKE ?)',
    );
    params.push(like, like, like, like, like, like);
  }

  return { where: where.join(' AND '), params, from, to, category };
}

function accountMap() {
  const map = new Map();
  for (const row of all('SELECT id, name FROM service_accounts')) map.set(row.id, row.name);
  return map;
}

/** 人员姓名脱敏：只保留第一个字，其余用 * 代替（如 张三 → 张*） */
function maskName(name) {
  const raw = String(name ?? '');
  if (!config.maskNames || !raw) return raw;
  const chars = Array.from(raw);
  if (chars.length <= 1) return raw;
  return chars[0] + '*'.repeat(chars.length - 1);
}

const SENSITIVE_KEY = /(^|[_-])(authorization|cookie|api-?key|apikey|token|secret|password)$/i;

function redactSensitive(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redactSensitive(item, depth + 1);
  }
  return out;
}

function labelFor(id, map) {
  if (!id) return '(未知)';
  const name = map?.get(id);
  if (name) return maskName(name);
  // 形如 svcacct_<workspaceUlid>_xxx 的是工作区默认账号（用于免费模型），不在服务账号列表里
  const wsUlid = String(config.orgId || '').replace(/^wrk_/, '');
  if (wsUlid && String(id).startsWith(`svcacct_${wsUlid}_`)) return '工作区默认账号';
  return '未登记账号';
}

// ---------------------------------------------------------------------------
// 时间分桶
// ---------------------------------------------------------------------------

function bucketExpr(bucket) {
  return bucket === 'hour'
    ? `strftime('%Y-%m-%d %H:00', l.started_at / 1000, 'unixepoch', ?)`
    : `strftime('%Y-%m-%d', l.started_at / 1000, 'unixepoch', ?)`;
}

function formatBucket(ts, bucket) {
  const local = new Date(ts + config.tzOffsetMinutes * 60_000);
  const iso = local.toISOString();
  return bucket === 'hour' ? `${iso.slice(0, 10)} ${iso.slice(11, 13)}:00` : iso.slice(0, 10);
}

function buildBucketList(from, to, bucket) {
  const step = bucket === 'hour' ? 3_600_000 : 86_400_000;
  const offset = config.tzOffsetMinutes * 60_000;
  const first = Math.floor((from + offset) / step) * step - offset;
  const keys = [];
  for (let t = first; t <= to; t += step) keys.push(formatBucket(t, bucket));
  return keys;
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

export async function registerApi(app) {
  app.get('/api/meta', async () => {
    const now = Date.now();
    const accounts = all('SELECT id, name, created_at FROM service_accounts ORDER BY created_at ASC')
      .map((a) => ({ ...a, name: maskName(a.name) }));
    const models = all(
      `SELECT model, COUNT(*) AS requests FROM request_logs
       WHERE model IS NOT NULL AND category = 'inference' AND started_at >= ?
       GROUP BY model ORDER BY requests DESC`,
      now - 30 * 86_400_000,
    ).map((r) => r.model);
    const range = get(
      'SELECT MIN(started_at) AS min, MAX(started_at) AS max, COUNT(*) AS total FROM request_logs',
    );
    const health = getHealth();
    return {
      accounts,
      models,
      dateRange: { min: range?.min ?? null, max: range?.max ?? null, totalLogs: range?.total ?? 0 },
      health,
      timezone: { display: config.tzDisplay, offsetMinutes: config.tzOffsetMinutes },
      colorDefaults: readColorDefaults(),
    };
  });

  app.get('/api/color-settings', async () => readColorSettings());

  app.put('/api/color-settings', async (req, reply) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return reply.code(415).send({ error: 'content-type must be application/json' });
    }
    try {
      return writeColorSettings(req.body);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.get('/api/stats/summary', async (req) => {
    const { where, params, from, to } = buildFilter(req.query);

    const row = get(
      `SELECT
         COUNT(*) AS requests,
         SUM(CASE WHEN l.outcome = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN l.outcome = 'succeeded' THEN 0 ELSE 1 END) AS failed,
         SUM(COALESCE(l.cost, 0)) AS cost,
         SUM(COALESCE(l.input_tokens, 0)) AS inputTokens,
         SUM(COALESCE(l.output_tokens, 0)) AS outputTokens,
         SUM(COALESCE(l.reasoning_tokens, 0)) AS reasoningTokens,
         SUM(COALESCE(l.cache_read_tokens, 0)) AS cacheReadTokens,
         SUM(COALESCE(l.cache_write_tokens, 0)) AS cacheWriteTokens,
         AVG(l.duration_ms) AS avgDurationMs,
         AVG(l.ttft_ms) AS avgTtftMs
       FROM request_logs l WHERE ${where}`,
      ...params,
    );

    const durationWhere = `${where} AND l.duration_ms IS NOT NULL`;
    const countRow = get(`SELECT COUNT(*) AS n FROM request_logs l WHERE ${durationWhere}`, ...params);
    const total = Number(countRow?.n || 0);
    let p95DurationMs = null;
    if (total > 0) {
      const offset = Math.min(total - 1, Math.floor(total * 0.95));
      const p95 = get(
        `SELECT l.duration_ms FROM request_logs l WHERE ${durationWhere}
         ORDER BY l.duration_ms ASC LIMIT 1 OFFSET ?`,
        ...params,
        offset,
      );
      p95DurationMs = p95?.duration_ms ?? null;
    }

    const requests = Number(row?.requests || 0);
    const succeeded = Number(row?.succeeded || 0);
    const inputTokens = Number(row?.inputTokens || 0);
    const outputTokens = Number(row?.outputTokens || 0);
    const reasoningTokens = Number(row?.reasoningTokens || 0);
    const cacheReadTokens = Number(row?.cacheReadTokens || 0);
    const cacheWriteTokens = Number(row?.cacheWriteTokens || 0);

    // 成功率按「全部结果」统计，不受默认的“仅成功”口径影响，方便继续观察失败。
    const overallFilter = buildFilter({ ...req.query, outcome: 'all' });
    const overall = get(
      `SELECT
         COUNT(*) AS requests,
         SUM(CASE WHEN l.outcome = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
         SUM(CASE WHEN l.outcome = 'succeeded' THEN 0 ELSE 1 END) AS failed
       FROM request_logs l WHERE ${overallFilter.where}`,
      ...overallFilter.params,
    );
    const overallRequests = Number(overall?.requests || 0);
    const overallSucceeded = Number(overall?.succeeded || 0);

    return {
      from,
      to,
      requests,
      succeeded,
      failed: Number(row?.failed || 0),
      successRate: requests ? succeeded / requests : 0,
      overallRequests,
      overallSucceeded,
      overallFailed: Number(overall?.failed || 0),
      overallSuccessRate: overallRequests ? overallSucceeded / overallRequests : 0,
      cost: Number(row?.cost || 0),
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      // 与 OpenCode Console 服务账号页一致：输入 + 输出 + 推理 + 缓存读 + 缓存写
      totalTokens: inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens,
      cacheHitRate: inputTokens + cacheReadTokens > 0 ? cacheReadTokens / (inputTokens + cacheReadTokens) : 0,
      avgDurationMs: row?.avgDurationMs ?? null,
      p95DurationMs,
      avgTtftMs: row?.avgTtftMs ?? null,
    };
  });

  app.get('/api/stats/timeseries', async (req, reply) => {
    const bucket = req.query.bucket === 'hour' ? 'hour' : 'day';
    const groupBy = ['account', 'model', 'none'].includes(req.query.groupBy) ? req.query.groupBy : 'account';
    const { where, params, from, to } = buildFilter(req.query);
    const step = bucket === 'hour' ? 3_600_000 : 86_400_000;
    const maxBuckets = 5000;
    if (Math.floor((to - from) / step) + 1 > maxBuckets) {
      return reply.code(400).send({ error: `时间范围过大，最多 ${maxBuckets} 个数据点` });
    }

    const keyExpr =
      groupBy === 'account' ? 'l.service_account_id' : groupBy === 'model' ? 'l.model' : `'total'`;

    const rows = all(
      `SELECT ${bucketExpr(bucket)} AS bucket, ${keyExpr} AS key,
              COUNT(*) AS requests,
              SUM(COALESCE(l.cost, 0)) AS cost,
              SUM(COALESCE(l.input_tokens, 0) + COALESCE(l.output_tokens, 0)
                  + COALESCE(l.reasoning_tokens, 0) + COALESCE(l.cache_read_tokens, 0)
                  + COALESCE(l.cache_write_tokens, 0)) AS tokens
       FROM request_logs l
       WHERE ${where}
       GROUP BY bucket, key
       ORDER BY bucket ASC`,
      config.sqliteTzModifier,
      ...params,
    );

    const buckets = buildBucketList(from, to, bucket);
    const index = new Map(buckets.map((b, i) => [b, i]));
    const labels = groupBy === 'account' ? accountMap() : null;
    const seriesMap = new Map();

    for (const row of rows) {
      const idx = index.get(row.bucket);
      if (idx === undefined) continue;
      const key = row.key ?? 'total';
      if (!seriesMap.has(key)) {
        const name = groupBy === 'account' ? labelFor(key, labels) : groupBy === 'model' ? key : '合计';
        seriesMap.set(key, {
          key,
          name,
          requests: new Array(buckets.length).fill(0),
          cost: new Array(buckets.length).fill(0),
          tokens: new Array(buckets.length).fill(0),
        });
      }
      const series = seriesMap.get(key);
      series.requests[idx] += Number(row.requests || 0);
      series.cost[idx] += Number(row.cost || 0);
      series.tokens[idx] += Number(row.tokens || 0);
    }

    return { bucket, groupBy, buckets, series: [...seriesMap.values()] };
  });

  app.get('/api/stats/breakdown', async (req) => {
    const by = req.query.by || 'account';
    const byAccountModel = by === 'account_model';
    const keyExprMap = {
      account: 'l.service_account_id',
      model: 'l.model',
      app: 'l.app',
      protocol: 'l.protocol',
      outcome: 'l.outcome',
      status: 'CAST(l.status_code AS TEXT)',
    };
    const keyExpr = byAccountModel ? keyExprMap.account : keyExprMap[by];
    if (!keyExpr) return { by, items: [] };

    const groupExpr = byAccountModel ? `${keyExpr}, l.model` : keyExpr;
    const modelSelect = byAccountModel ? ', l.model AS model' : '';
    const { where, params } = buildFilter(req.query, { defaultCategory: by === 'status' ? 'all' : 'inference' });
    const rows = all(
      `SELECT ${keyExpr} AS key${modelSelect},
              COUNT(*) AS requests,
              SUM(CASE WHEN l.outcome = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
              SUM(COALESCE(l.cost, 0)) AS cost,
              SUM(COALESCE(l.input_tokens, 0)) AS inputTokens,
              SUM(COALESCE(l.output_tokens, 0)) AS outputTokens,
              SUM(COALESCE(l.reasoning_tokens, 0)) AS reasoningTokens,
              SUM(COALESCE(l.cache_read_tokens, 0)) AS cacheReadTokens,
              SUM(COALESCE(l.cache_write_tokens, 0)) AS cacheWriteTokens
       FROM request_logs l
       WHERE ${where}
       GROUP BY ${groupExpr}
       ORDER BY cost DESC, requests DESC
       LIMIT 200`,
      ...params,
    );

    const labels = by === 'account' || byAccountModel ? accountMap() : null;
    const items = rows.map((row) => ({
      key: row.key ?? '(unknown)',
      label: labels ? labelFor(row.key, labels) : row.key || '(unknown)',
      ...(byAccountModel ? { model: row.model || '(unknown)' } : {}),
      requests: Number(row.requests || 0),
      succeeded: Number(row.succeeded || 0),
      successRate: row.requests ? Number(row.succeeded || 0) / Number(row.requests) : 0,
      cost: Number(row.cost || 0),
      inputTokens: Number(row.inputTokens || 0),
      outputTokens: Number(row.outputTokens || 0),
      reasoningTokens: Number(row.reasoningTokens || 0),
      cacheReadTokens: Number(row.cacheReadTokens || 0),
      cacheWriteTokens: Number(row.cacheWriteTokens || 0),
      totalTokens:
        Number(row.inputTokens || 0) +
        Number(row.outputTokens || 0) +
        Number(row.reasoningTokens || 0) +
        Number(row.cacheReadTokens || 0) +
        Number(row.cacheWriteTokens || 0),
    }));
    return { by, items };
  });

  app.get('/api/logs', async (req) => {
    const { where, params } = buildFilter(req.query);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));
    const sortWhitelist = ['started_at', 'cost', 'duration_ms', 'input_tokens', 'output_tokens', 'ttft_ms'];
    const sort = sortWhitelist.includes(req.query.sort) ? req.query.sort : 'started_at';
    const order = String(req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const totalRow = get(`SELECT COUNT(*) AS n FROM request_logs l WHERE ${where}`, ...params);
    const total = Number(totalRow?.n || 0);

    const labelMap = accountMap();
    const items = all(
      `SELECT l.id, l.request_id, l.category, l.outcome, l.started_at, l.finished_at,
              l.duration_ms, l.protocol, l.product, l.path, l.method, l.stream, l.app,
              l.session_id, l.user_id, l.user_agent, l.service_account_id, l.service_api_key_id,
              l.requested_model, l.model, l.provider, l.status_code, l.error_code, l.error_message,
              l.finish_reason, l.ttft_ms, l.input_tokens, l.output_tokens, l.reasoning_tokens,
              l.cache_read_tokens, l.cache_write_tokens, l.cost, l.provider_cost,
              l.country, l.region, l.city, l.attempt_count,
              a.name AS account_name
       FROM request_logs l
       LEFT JOIN service_accounts a ON a.id = l.service_account_id
       WHERE ${where}
       ORDER BY l.${sort} ${order}
       LIMIT ? OFFSET ?`,
      ...params,
      pageSize,
      (page - 1) * pageSize,
    ).map((row) => ({
      ...row,
      account_name: row.account_name ? maskName(row.account_name) : row.account_name,
      account_label: row.account_name ? maskName(row.account_name) : labelFor(row.service_account_id, labelMap),
    }));

    return { items, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
  });

  app.get('/api/logs/:id', async (req, reply) => {
    const row = get('SELECT * FROM request_logs WHERE id = ?', req.params.id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    const account = row.service_account_id
      ? get('SELECT id, name FROM service_accounts WHERE id = ?', row.service_account_id)
      : null;
    const parsed = {};
    for (const field of ['attempts_json', 'request_headers_json', 'response_headers_json', 'metadata_json', 'raw_json']) {
      try {
        parsed[field] = row[field] ? redactSensitive(JSON.parse(row[field])) : null;
      } catch {
        parsed[field] = null;
      }
    }
    return { ...row, accountName: account?.name ? maskName(account.name) : null, parsed };
  });

  app.get('/api/accounts', async () => {
    const accounts = all('SELECT * FROM service_accounts ORDER BY created_at ASC');
    const keys = all('SELECT * FROM api_keys ORDER BY created_at ASC');
    const since = Date.now() - 7 * 86_400_000;
    const usage = all(
      `SELECT service_account_id,
              COUNT(*) AS requests,
              SUM(CASE WHEN outcome = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
              SUM(COALESCE(cost, 0)) AS cost,
              SUM(COALESCE(input_tokens, 0)) AS inputTokens,
              SUM(COALESCE(output_tokens, 0)) AS outputTokens,
              SUM(COALESCE(reasoning_tokens, 0)) AS reasoningTokens,
              SUM(COALESCE(cache_read_tokens, 0)) AS cacheReadTokens,
              SUM(COALESCE(cache_write_tokens, 0)) AS cacheWriteTokens
       FROM request_logs
       WHERE category = 'inference' AND outcome = 'succeeded' AND started_at >= ?
       GROUP BY service_account_id`,
      since,
    );
    const usageMap = new Map(usage.map((u) => [u.service_account_id, u]));
    return {
      since,
      accounts: accounts.map((account) => {
        const { raw_json: _accountRaw, ...accountRest } = account;
        return {
          ...accountRest,
          name: maskName(account.name),
          keys: keys
            .filter((k) => k.service_account_id === account.id)
            .map((k) => {
              const { raw_json: _keyRaw, ...keyRest } = k;
              return { ...keyRest, name: maskName(k.name) };
            }),
          usage7d: (() => {
            const u = usageMap.get(account.id) || {
              requests: 0,
              succeeded: 0,
              cost: 0,
              inputTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            };
            return {
              ...u,
              totalTokens:
                Number(u.inputTokens || 0) +
                Number(u.outputTokens || 0) +
                Number(u.reasoningTokens || 0) +
                Number(u.cacheReadTokens || 0) +
                Number(u.cacheWriteTokens || 0),
            };
          })(),
        };
      }),
    };
  });

  app.get('/api/status/latest', async () => {
    const row = get('SELECT * FROM go_status_snapshots ORDER BY captured_at DESC LIMIT 1');
    if (!row) return { snapshot: null };
    const usd = (microcents) => (microcents === null || microcents === undefined ? null : Number(microcents) / MICROCENTS_PER_USD);
    const meter = (limit, used, resetsAt, startsAt) => ({
      limitUsd: usd(limit),
      usedUsd: usd(used),
      pct: limit ? Number(used) / Number(limit) : 0,
      resetsAt,
      startsAt,
    });
    return {
      snapshot: {
        capturedAt: row.captured_at,
        subscriberUserId: row.subscriber_user_id,
        product: row.product,
        renewalProduct: row.renewal_product,
        renewalCurrency: row.renewal_currency,
        useBalance: !!row.use_balance,
        cancelAtPeriodEnd: !!row.cancel_at_period_end,
        renewalStopReason: row.renewal_stop_reason,
        resumability: row.resumability,
        renewalPending: !!row.renewal_pending,
        nextPeriodPaid: !!row.next_period_paid,
        access: { startsAt: row.access_starts_at, endsAt: row.access_ends_at },
        meters: {
          fiveHour: meter(row.five_hour_limit_microcents, row.five_hour_used_microcents, row.five_hour_resets_at, row.five_hour_starts_at),
          week: meter(row.week_limit_microcents, row.week_used_microcents, row.week_resets_at, row.week_starts_at),
          month: meter(row.month_limit_microcents, row.month_used_microcents, row.month_resets_at, row.month_starts_at),
        },
        upgradePrice: row.upgrade_price_microcents
          ? { usd: usd(row.upgrade_price_microcents), currency: row.upgrade_currency }
          : null,
      },
    };
  });

  app.get('/api/status/history', async (req) => {
    const from = Number(req.query.from) || Date.now() - 7 * 86_400_000;
    const rows = all(
      'SELECT captured_at, five_hour_used_microcents, week_used_microcents, month_used_microcents FROM go_status_snapshots WHERE captured_at >= ? ORDER BY captured_at ASC',
      from,
    );
    return {
      items: rows.map((r) => ({
        capturedAt: r.captured_at,
        fiveHourUsedUsd: Number(r.five_hour_used_microcents || 0) / MICROCENTS_PER_USD,
        weekUsedUsd: Number(r.week_used_microcents || 0) / MICROCENTS_PER_USD,
        monthUsedUsd: Number(r.month_used_microcents || 0) / MICROCENTS_PER_USD,
      })),
    };
  });

  app.get('/api/health', async () => getHealth());

  app.get('/api/gaps', async () =>
    all('SELECT * FROM data_gaps ORDER BY gap_from ASC LIMIT 500'),
  );

  app.get('/api/backfill/current', async () => {
    const job = getActiveBackfill();
    const last = get('SELECT * FROM backfill_jobs ORDER BY id DESC LIMIT 1');
    return { active: job || null, last: last || null };
  });

  app.get('/api/backfill/history', async () =>
    all('SELECT * FROM backfill_jobs ORDER BY id DESC LIMIT 50'),
  );

  app.get('/api/sync-runs', async () =>
    all('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 100'),
  );

  app.get('/api/auth/status', async () => {
    const health = getHealth();
    return { ...health.auth, authStatus: health.authStatus, cookie: cookieMeta() };
  });

  app.post('/api/auth/parse', async (req, reply) => {
    const ip = String(req.ip || '');
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!isLocal) return reply.code(403).send({ error: '仅允许本机操作' });

    const text = req.body?.text;
    if (!text || !String(text).trim()) return reply.code(400).send({ error: '内容为空' });

    const { cookie, source, pairs } = extractCookie(text);
    if (!cookie || !isValidCookie(cookie)) {
      return {
        ok: false,
        error: '没有识别出有效的 Cookie。请粘贴浏览器复制的完整 curl 命令（含 -b 或 Cookie 头），不要只粘贴请求 URL。',
      };
    }
    return {
      ok: true,
      source,
      preview: maskCookie(cookie),
      pairs: pairs.map((p) => ({ name: p.name, preview: maskValue(p.value) })),
    };
  });

  app.post('/api/auth/cookie', async (req, reply) => {
    const ip = String(req.ip || '');
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!isLocal) return reply.code(403).send({ error: '仅允许本机操作' });

    const cookie = req.body?.cookie;
    if (!cookie || !String(cookie).trim()) return reply.code(400).send({ error: 'Cookie 不能为空' });

    try {
      writeCookie(cookie);
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }

    try {
      await validateAuth();
    } catch (err) {
      setState('auth_status', 'expired', Date.now());
      setState('auth_error', String(err.message).slice(0, 500), Date.now());
      return reply.code(400).send({ error: `校验失败：${err.message}` });
    }

    const now = Date.now();
    setState('auth_status', 'ok', now);
    setState('auth_checked_at', now, now);
    setState('auth_error', null, now);

    // 关键：水位为空（全新部署 / 删库）时必须回溯历史，而不是从 now 开始
    const plan = planBackfill({ reason: 'cookie_expired' });
    const job = createBackfillJob(plan);
    void logsTick({ force: true });

    return { ok: true, backfillJob: job, bootstrap: plan.bootstrap };
  });

  app.post('/api/sync', async () => {
    void syncNow({ force: true });
    return { started: true, at: Date.now() };
  });

  app.post('/api/sync/backfill', async (req) => {
    const plan = planBackfill({
      from: req.body?.from,
      to: req.body?.to,
      reason: req.body?.reason || 'manual',
    });
    const job = createBackfillJob(plan);
    void logsTick({ force: true });
    return { job, bootstrap: plan.bootstrap };
  });

  app.post('/api/status/refresh', async () => {
    await statusTick({ force: true });
    await accountsTick({ force: true });
    return { ok: true };
  });

  app.get('/api/export.csv', async (req, reply) => {
    const { where, params } = buildFilter(req.query);
    const rows = all(
      `SELECT l.started_at, l.outcome, l.category, l.model, l.protocol, l.status_code,
              l.duration_ms, l.ttft_ms, l.input_tokens, l.output_tokens, l.reasoning_tokens,
              l.cache_read_tokens, l.cache_write_tokens, l.cost, l.session_id, l.service_account_id,
              l.error_code, l.error_message, a.name AS account_name
       FROM request_logs l
       LEFT JOIN service_accounts a ON a.id = l.service_account_id
       WHERE ${where}
       ORDER BY l.started_at DESC
       LIMIT 200000`,
      ...params,
    );

    const header = [
      'time', 'account', 'model', 'category', 'outcome', 'statusCode', 'durationMs', 'ttftMs',
      'inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens',
      'cost', 'protocol', 'sessionID', 'errorCode', 'errorMessage',
    ];
    const escape = (v) => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push([
        new Date(r.started_at + config.tzOffsetMinutes * 60_000).toISOString().replace('T', ' ').slice(0, 19),
        maskName(r.account_name) || r.service_account_id || '',
        r.model || '',
        r.category || '',
        r.outcome || '',
        r.status_code ?? '',
        r.duration_ms ?? '',
        r.ttft_ms ?? '',
        r.input_tokens ?? '',
        r.output_tokens ?? '',
        r.reasoning_tokens ?? '',
        r.cache_read_tokens ?? '',
        r.cache_write_tokens ?? '',
        r.cost ?? '',
        r.protocol || '',
        r.session_id || '',
        r.error_code || '',
        r.error_message || '',
      ].map(escape).join(','));
    }

    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="opencode-usage-${Date.now()}.csv"`);
    return `\ufeff${lines.join('\n')}`;
  });

  app.get('/api/status-snapshot', async () => {
    const row = get('SELECT * FROM go_status_snapshots ORDER BY captured_at DESC LIMIT 1');
    return row || null;
  });

  app.get('/api/debug/counts', async () => {
    return {
      logs: get('SELECT COUNT(*) AS n FROM request_logs')?.n,
      inference: get("SELECT COUNT(*) AS n FROM request_logs WHERE category = 'inference'")?.n,
      accounts: get('SELECT COUNT(*) AS n FROM service_accounts')?.n,
      keys: get('SELECT COUNT(*) AS n FROM api_keys')?.n,
      statusSnapshots: get('SELECT COUNT(*) AS n FROM go_status_snapshots')?.n,
    };
  });

  // 保持引用，避免打包器/静态检查误删
  void run;
  void syncStatus;
}
