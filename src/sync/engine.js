import { config, log } from '../config.js';
import { all, db, get, getState, run, setState, transaction } from '../db/index.js';
import {
  AuthError,
  getGoStatus,
  getServiceAccounts,
  requestLogs,
} from '../opencode/client.js';
import { ensureAuth, getAuthState, recordAuthExpired } from './auth.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let logsRunning = false;
let statusRunning = false;
let accountsRunning = false;
let schedulerTimer = null;
let lastLogsAttempt = 0;
let lastStatusAttempt = 0;
let lastAccountsAttempt = 0;

// ---------------------------------------------------------------------------
// 日志写入
// ---------------------------------------------------------------------------

const LOG_COLUMNS = [
  'id', 'request_id', 'workspace_id', 'category', 'outcome',
  'started_at', 'finished_at', 'duration_ms', 'protocol', 'product',
  'path', 'method', 'stream', 'app', 'session_id', 'user_id', 'user_agent',
  'service_account_id', 'service_api_key_id', 'requested_model', 'model',
  'provider', 'connection_id', 'status_code', 'error_code', 'error_message',
  'finish_reason', 'ttft_ms', 'input_tokens', 'output_tokens',
  'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'cost', 'provider_cost', 'country', 'region', 'city', 'attempt_count',
  'attempts_json', 'request_headers_json', 'response_headers_json',
  'metadata_json', 'raw_json', 'synced_at',
];

const LOG_UPDATE_COLUMNS = LOG_COLUMNS.filter((c) => c !== 'id');

const UPSERT_LOG_SQL = `
  INSERT INTO request_logs (${LOG_COLUMNS.join(', ')})
  VALUES (${LOG_COLUMNS.map(() => '?').join(', ')})
  ON CONFLICT(id) DO UPDATE SET
    ${LOG_UPDATE_COLUMNS.map((c) => `${c} = excluded.${c}`).join(', ')}
`;

function numberOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(value) {
  if (value === undefined || value === null) return null;
  return String(value);
}

function jsonOrNull(value) {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function mapLog(item, syncedAt) {
  return [
    item.id,
    textOrNull(item.requestID),
    textOrNull(item.workspaceID),
    textOrNull(item.category) || 'unknown',
    textOrNull(item.outcome) || 'unknown',
    Number(item.startedAt) || 0,
    numberOrNull(item.finishedAt),
    numberOrNull(item.durationMs),
    textOrNull(item.protocol),
    textOrNull(item.product),
    textOrNull(item.path),
    textOrNull(item.method),
    item.stream === undefined || item.stream === null ? null : item.stream ? 1 : 0,
    textOrNull(item.app),
    textOrNull(item.sessionID),
    textOrNull(item.userID),
    textOrNull(item.userAgent),
    textOrNull(item.serviceAccountID),
    textOrNull(item.serviceAPIKeyID),
    textOrNull(item.requestedModel),
    textOrNull(item.model),
    textOrNull(item.provider),
    textOrNull(item.connectionID),
    numberOrNull(item.statusCode),
    textOrNull(item.errorCode),
    textOrNull(item.errorMessage),
    textOrNull(item.finish?.reason),
    numberOrNull(item.timeToFirstTokenMs),
    numberOrNull(item.inputTokens),
    numberOrNull(item.outputTokens),
    numberOrNull(item.reasoningTokens),
    numberOrNull(item.cacheReadTokens),
    numberOrNull(item.cacheWriteTokens),
    numberOrNull(item.cost),
    numberOrNull(item.providerCost),
    textOrNull(item.country),
    textOrNull(item.region),
    textOrNull(item.city),
    numberOrNull(item.attemptCount),
    jsonOrNull(item.attempts),
    jsonOrNull(item.requestHeaders),
    jsonOrNull(item.responseHeaders),
    jsonOrNull(item.metadata),
    jsonOrNull(item),
    syncedAt,
  ];
}

export function upsertLogs(items) {
  if (!items?.length) return 0;
  const now = Date.now();
  const stmt = db.prepare(UPSERT_LOG_SQL);
  transaction(() => {
    for (const item of items) {
      if (!item?.id) continue;
      stmt.run(...mapLog(item, now));
    }
  });
  return items.length;
}

// ---------------------------------------------------------------------------
// 通用时间范围同步
// ---------------------------------------------------------------------------

export async function syncRange({ since, until, maxPages = Infinity, onPage } = {}) {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) {
    return { pages: 0, records: 0, incomplete: false };
  }

  let cursor = until;
  let pages = 0;
  let records = 0;

  while (pages < maxPages) {
    const page = await requestLogs({
      since,
      until: cursor,
      limit: config.syncPageLimit,
    });
    const items = page.items || [];
    if (!items.length) break;

    upsertLogs(items);
    records += items.length;
    pages += 1;

    const earliest = Math.min(...items.map((item) => Number(item.startedAt) || 0));
    if (onPage) await onPage({ pages, records, earliest });

    if (items.length < config.syncPageLimit || earliest <= since) break;
    cursor = earliest - 1;
    await sleep(config.syncPageDelayMs);
  }

  return { pages, records, incomplete: pages >= maxPages };
}

// ---------------------------------------------------------------------------
// 账号 / Key / 订阅状态
// ---------------------------------------------------------------------------

export async function syncAccounts() {
  const pageSize = 100;
  let page = 1;
  let totalPages = 1;
  let accounts = 0;
  let keys = 0;

  do {
    const data = await getServiceAccounts({ page, pageSize });
    totalPages = Number(data?.pageInfo?.pageCount) || 1;
    const items = data?.items || [];
    const now = Date.now();

    transaction(() => {
      for (const entry of items) {
        const account = entry.account || {};
        if (!account.id) continue;
        run(
          `INSERT INTO service_accounts (id, name, ip_allowlist, created_at, raw_json, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             ip_allowlist = excluded.ip_allowlist,
             created_at = excluded.created_at,
             raw_json = excluded.raw_json,
             last_synced_at = excluded.last_synced_at`,
          account.id,
          account.name || account.id,
          jsonOrNull(account.ipAllowlist),
          textOrNull(account.createdAt),
          jsonOrNull(account),
          now,
        );
        accounts += 1;

        for (const key of entry.keys || []) {
          if (!key.id) continue;
          run(
            `INSERT INTO api_keys (
               id, service_account_id, name, permissions, scopes_json, token_hint,
               status, expires_at, last_used_at, created_at, raw_json, last_synced_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               service_account_id = excluded.service_account_id,
               name = excluded.name,
               permissions = excluded.permissions,
               scopes_json = excluded.scopes_json,
               token_hint = excluded.token_hint,
               status = excluded.status,
               expires_at = excluded.expires_at,
               last_used_at = excluded.last_used_at,
               created_at = excluded.created_at,
               raw_json = excluded.raw_json,
               last_synced_at = excluded.last_synced_at`,
            key.id,
            account.id,
            textOrNull(key.name),
            textOrNull(key.permissions),
            jsonOrNull(key.scopes || []),
            textOrNull(key.tokenHint),
            textOrNull(key.status),
            textOrNull(key.expiresAt),
            textOrNull(key.lastUsedAt),
            textOrNull(key.createdAt),
            jsonOrNull(key),
            now,
          );
          keys += 1;
        }
      }
    });

    page += 1;
  } while (page <= totalPages);

  setState('accounts_last_success', Date.now());
  return { accounts, keys };
}

export async function syncStatus() {
  const data = await getGoStatus();
  const access = data?.access || {};
  const meters = access.meters || {};
  const five = meters.fiveHour || {};
  const week = meters.week || {};
  const month = meters.month || {};
  const upgrade = data?.upgradePrice || {};
  const now = Date.now();

  run(
    `INSERT INTO go_status_snapshots (
       captured_at, subscriber_user_id, product, renewal_product, renewal_currency,
       use_balance, cancel_at_period_end, renewal_stop_reason, resumability,
       renewal_pending, next_period_paid, access_starts_at, access_ends_at,
       five_hour_starts_at, five_hour_resets_at, five_hour_limit_microcents, five_hour_used_microcents,
       week_starts_at, week_resets_at, week_limit_microcents, week_used_microcents,
       month_starts_at, month_resets_at, month_limit_microcents, month_used_microcents,
       upgrade_price_microcents, upgrade_currency, raw_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    now,
    textOrNull(data?.subscriberUserId),
    textOrNull(data?.product),
    textOrNull(data?.renewalProduct),
    textOrNull(data?.renewalCurrency),
    data?.useBalance ? 1 : 0,
    data?.cancelAtPeriodEnd ? 1 : 0,
    textOrNull(data?.renewalStopReason),
    textOrNull(data?.resumability),
    data?.renewalPending ? 1 : 0,
    data?.nextPeriodPaid ? 1 : 0,
    textOrNull(access.startsAt),
    textOrNull(access.endsAt),
    textOrNull(five.startsAt),
    textOrNull(five.resetsAt),
    numberOrNull(five.limitMicroCents),
    numberOrNull(five.usedMicroCents),
    textOrNull(week.startsAt),
    textOrNull(week.resetsAt),
    numberOrNull(week.limitMicroCents),
    numberOrNull(week.usedMicroCents),
    textOrNull(month.startsAt),
    textOrNull(month.resetsAt),
    numberOrNull(month.limitMicroCents),
    numberOrNull(month.usedMicroCents),
    numberOrNull(upgrade.amountMicroCents),
    textOrNull(upgrade.currency),
    jsonOrNull(data),
  );

  setState('status_last_success', now);
  return { capturedAt: now };
}

// ---------------------------------------------------------------------------
// 回填任务
// ---------------------------------------------------------------------------

export function getActiveBackfill() {
  return get(
    `SELECT * FROM backfill_jobs
     WHERE status IN ('pending', 'running', 'paused')
     ORDER BY id DESC LIMIT 1`,
  );
}

export function getCoveredUntil() {
  return Number(getState('logs_covered_until', 0)) || 0;
}

/** 允许回溯的天数：不超过去重保留期（留安全边际） */
export function recoverableDays() {
  return Math.max(1, Math.min(config.bootstrapDays, config.retentionDays - config.backfillSafetyDays));
}

/** 当前时间点还能回填到的最早时刻 */
export function earliestRecoverableAt(now = Date.now()) {
  return now - recoverableDays() * 86_400_000;
}

/**
 * 规划一个回填区间：
 *  - 显式给了 from → 用它（超过保留期的部分由 runBackfill 截断并记录缺口）
 *  - 没有水位（全新部署 / 删库重来）→ bootstrap，回溯 recoverableDays 天
 *  - 有水位 → 从水位补到 to
 * 关键点：**不会生成零长度任务**，否则会把水位错误地推进到 now，导致历史永远补不回来。
 */
export function planBackfill({ from, to, reason } = {}) {
  const now = Date.now();
  const gapTo = Number(to) > 0 ? Number(to) : now;
  const explicitFrom = Number(from) > 0 ? Number(from) : 0;
  const covered = getCoveredUntil();
  const days = recoverableDays();

  if (explicitFrom) {
    return {
      gapFrom: Math.min(explicitFrom, gapTo - 1000),
      gapTo,
      reason: reason || 'manual',
      bootstrap: !covered,
      days,
    };
  }
  if (!covered) {
    return {
      gapFrom: earliestRecoverableAt(now),
      gapTo: now,
      reason: 'bootstrap',
      bootstrap: true,
      days,
    };
  }
  return {
    gapFrom: Math.min(covered, gapTo - 1000),
    gapTo,
    reason: reason || 'downtime',
    bootstrap: false,
    days,
  };
}

export function createBackfillJob({ gapFrom, gapTo, reason = 'manual' }) {
  let from = Number(gapFrom);
  let to = Number(gapTo);
  let why = reason;

  // 防御：非法区间或零长度区间不允许入库，否则会把覆盖水位错误地推到 now
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    const plan = planBackfill({ reason });
    from = plan.gapFrom;
    to = plan.gapTo;
    why = plan.reason;
  }

  const active = getActiveBackfill();
  if (active) {
    const newFrom = Math.min(Number(active.gap_from), from);
    const newTo = Math.max(Number(active.gap_to), to);
    const newCursor = Math.min(Number(active.cursor_from), newFrom);
    if (newFrom !== active.gap_from || newTo !== active.gap_to || newCursor !== active.cursor_from) {
      run(
        `UPDATE backfill_jobs
         SET gap_from = ?, gap_to = ?, cursor_from = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        newFrom,
        newTo,
        newCursor,
        active.status === 'done' ? 'pending' : active.status,
        Date.now(),
        active.id,
      );
    }
    return get('SELECT * FROM backfill_jobs WHERE id = ?', active.id);
  }

  const now = Date.now();
  const result = run(
    `INSERT INTO backfill_jobs
       (status, reason, gap_from, gap_to, cursor_from, pages_done, records_done, created_at, updated_at)
     VALUES ('pending', ?, ?, ?, ?, 0, 0, ?, ?)`,
    why,
    from,
    to,
    from,
    now,
    now,
  );
  return get('SELECT * FROM backfill_jobs WHERE id = ?', Number(result.lastInsertRowid));
}

function updateJob(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE backfill_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
  run(sql, ...keys.map((k) => fields[k]), Date.now(), id);
}

export async function runBackfill({ maxPages = config.backfillMaxPagesPerTick } = {}) {
  let job = getActiveBackfill();
  if (!job) return { status: 'none' };

  if (job.status === 'paused') {
    updateJob(job.id, { status: 'running', last_error: null });
    job = getActiveBackfill();
  }

  const earliestRecoverable = Date.now() - (config.retentionDays - config.backfillSafetyDays) * 86_400_000;
  let cursor = Number(job.cursor_from);
  const gapTo = Number(job.gap_to);

  if (cursor < earliestRecoverable) {
    // 只有真正超过保留期才记录缺口，避免毫秒级误差产生假缺口
    if (earliestRecoverable - cursor > 60_000) {
      run(
        `INSERT INTO data_gaps (gap_from, gap_to, reason, recoverable, created_at)
         VALUES (?, ?, 'beyond_retention', 0, ?)`,
        cursor,
        earliestRecoverable,
        Date.now(),
      );
    }
    cursor = earliestRecoverable;
    updateJob(job.id, { cursor_from: cursor, status: 'running' });
  }

  let pagesThisTick = 0;
  let recordsThisTick = 0;
  let pagesDone = Number(job.pages_done) || 0;
  let recordsDone = Number(job.records_done) || 0;

  while (cursor < gapTo && pagesThisTick < maxPages) {
    const chunkEnd = Math.min(cursor + config.backfillChunkMs, gapTo);
    const remainingPages = maxPages - pagesThisTick;

    let result;
    try {
      result = await syncRange({
        since: cursor,
        until: chunkEnd,
        maxPages: remainingPages,
      });
    } catch (err) {
      updateJob(job.id, {
        status: err instanceof AuthError ? 'paused' : 'pending',
        pages_done: pagesDone,
        records_done: recordsDone,
        last_error: String(err.message || err).slice(0, 500),
      });
      throw err;
    }

    pagesThisTick += result.pages;
    recordsThisTick += result.records;
    pagesDone += result.pages;
    recordsDone += result.records;

    if (result.incomplete) {
      updateJob(job.id, {
        status: 'pending',
        pages_done: pagesDone,
        records_done: recordsDone,
        last_error: '达到单次页数上限，下一轮继续',
      });
      return { status: 'pending', pages: pagesThisTick, records: recordsThisTick, cursor };
    }

    cursor = chunkEnd;
    updateJob(job.id, {
      status: 'running',
      cursor_from: cursor,
      pages_done: pagesDone,
      records_done: recordsDone,
      last_error: null,
    });

    if (cursor < gapTo) await sleep(config.syncPageDelayMs);
  }

  if (cursor >= gapTo) {
    updateJob(job.id, {
      status: 'done',
      cursor_from: gapTo,
      pages_done: pagesDone,
      records_done: recordsDone,
      last_error: null,
    });
    const covered = Number(getState('logs_covered_until', 0)) || 0;
    setState('logs_covered_until', Math.max(covered, gapTo));
    setState('logs_last_success', Date.now());
    log(`回填完成：${recordsDone} 条，${pagesDone} 页`);
    return { status: 'done', pages: pagesThisTick, records: recordsThisTick, cursor };
  }

  updateJob(job.id, {
    status: 'pending',
    pages_done: pagesDone,
    records_done: recordsDone,
  });
  return { status: 'pending', pages: pagesThisTick, records: recordsThisTick, cursor };
}

// ---------------------------------------------------------------------------
// 调度与主流程
// ---------------------------------------------------------------------------

function recordRun(mode, startedAt, pages, records, status, error = null) {
  run(
    `INSERT INTO sync_runs (mode, started_at, finished_at, pages, records, status, error)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    mode,
    startedAt,
    Date.now(),
    pages,
    records,
    status,
    error ? String(error).slice(0, 500) : null,
  );
}

export async function logsTick({ force = false, drain = false } = {}) {
  if (logsRunning) return { skipped: true, reason: 'busy' };
  const now = Date.now();
  const hasActiveJob = Boolean(getActiveBackfill());
  if (!force && !hasActiveJob && now - lastLogsAttempt < config.syncLogsMs) {
    return { skipped: true, reason: 'interval' };
  }

  logsRunning = true;
  lastLogsAttempt = now;
  setState('last_attempt_at', now, now);
  const startedAt = now;

  try {
    const ok = await ensureAuth({ force });
    if (!ok) {
      recordRun('incremental', startedAt, 0, 0, 'auth_expired', getAuthState().lastError);
      return { skipped: true, reason: 'auth' };
    }

    let job = getActiveBackfill();
    if (!job) {
      const covered = getCoveredUntil();
      if (!covered) {
        const plan = planBackfill({ reason: 'bootstrap' });
        job = createBackfillJob(plan);
        log(`首次启动：回溯 ${plan.days} 天（${new Date(plan.gapFrom).toISOString()} 起）`);
      } else if (Date.now() - covered > config.gapThresholdMs) {
        const plan = planBackfill({ reason: 'downtime' });
        job = createBackfillJob(plan);
        log(`检测到 ${Math.round((Date.now() - covered) / 60_000)} 分钟缺口，开始回填`);
      }
    }

    if (job) {
      let result;
      do {
        result = await runBackfill();
        if (!drain) break;
      } while (result.status === 'pending');

      recordRun('backfill', startedAt, result.pages || 0, result.records || 0, result.status);
      setState('last_error', result.status === 'done' ? null : getState('last_error', null), Date.now());
      return result;
    }

    const covered = getCoveredUntil();
    const since = Math.max(covered - config.syncOverlapMs, Date.now() - config.retentionDays * 86_400_000);
    const until = Date.now();
    const result = await syncRange({ since, until });

    setState('logs_covered_until', until, Date.now());
    setState('logs_last_success', Date.now(), Date.now());
    setState('last_error', null, Date.now());
    recordRun('incremental', startedAt, result.pages, result.records, 'success');
    if (result.records > 0) log(`增量同步：${result.records} 条，${result.pages} 页`);
    return result;
  } catch (err) {
    if (err instanceof AuthError) {
      recordAuthExpired(err);
      recordRun('incremental', startedAt, 0, 0, 'auth_expired', err.message);
    } else {
      setState('last_error', String(err.message || err).slice(0, 500), Date.now());
      recordRun('incremental', startedAt, 0, 0, 'failed', err.message);
      log('同步失败:', err.message);
    }
    return { error: err.message };
  } finally {
    logsRunning = false;
  }
}

export async function statusTick({ force = false } = {}) {
  if (statusRunning) return { skipped: true };
  if (!force && Date.now() - lastStatusAttempt < config.syncStatusMs) return { skipped: true };
  statusRunning = true;
  lastStatusAttempt = Date.now();
  try {
    const ok = await ensureAuth();
    if (!ok) return { skipped: true, reason: 'auth' };
    await syncStatus();
    return { ok: true };
  } catch (err) {
    if (err instanceof AuthError) recordAuthExpired(err);
    else log('订阅状态同步失败:', err.message);
    return { error: err.message };
  } finally {
    statusRunning = false;
  }
}

export async function accountsTick({ force = false } = {}) {
  if (accountsRunning) return { skipped: true };
  if (!force && Date.now() - lastAccountsAttempt < config.syncAccountsMs) return { skipped: true };
  accountsRunning = true;
  lastAccountsAttempt = Date.now();
  try {
    const ok = await ensureAuth();
    if (!ok) return { skipped: true, reason: 'auth' };
    const result = await syncAccounts();
    return result;
  } catch (err) {
    if (err instanceof AuthError) recordAuthExpired(err);
    else log('账号同步失败:', err.message);
    return { error: err.message };
  } finally {
    accountsRunning = false;
  }
}

export async function syncNow({ force = true, drain = false } = {}) {
  const [logs, status, accounts] = await Promise.all([
    logsTick({ force, drain }),
    statusTick({ force }),
    accountsTick({ force }),
  ]);
  return { logs, status, accounts };
}

export function startScheduler() {
  if (schedulerTimer) return;
  setTimeout(() => {
    statusTick({ force: true }).catch(() => {});
    accountsTick({ force: true }).catch(() => {});
    logsTick({ force: true }).catch(() => {});
  }, 1000);

  schedulerTimer = setInterval(() => {
    logsTick().catch(() => {});
    statusTick().catch(() => {});
    accountsTick().catch(() => {});
  }, config.syncTickMs);
  schedulerTimer.unref?.();
  log(`调度器已启动：日志每 ${Math.round(config.syncLogsMs / 60_000)} 分钟同步一次`);
}

export function stopScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}

export function getHealth() {
  const covered = Number(getState('logs_covered_until', 0)) || null;
  const now = Date.now();
  const auth = getAuthState();
  const activeJob = getActiveBackfill();
  const counts = get('SELECT COUNT(*) AS n FROM request_logs');
  return {
    now,
    authStatus: auth.status,
    auth: {
      checkedAt: auth.checkedAt,
      expiredAt: auth.expiredAt,
      lastError: auth.lastError,
      hasCookie: auth.hasCookie,
      cookie: auth.cookie,
    },
    logsCoveredUntil: covered,
    gapMs: covered ? Math.max(0, now - covered) : null,
    gapMinutes: covered ? Math.round((now - covered) / 60_000) : null,
    earliestRecoverable: earliestRecoverableAt(now),
    recoverableDays: recoverableDays(),
    needsBootstrap: !covered,
    lastSyncAt: Number(getState('logs_last_success', 0)) || null,
    lastAttemptAt: Number(getState('last_attempt_at', 0)) || null,
    lastError: getState('last_error', null),
    totalLogs: Number(counts?.n || 0),
    backfill: activeJob
      ? {
          id: activeJob.id,
          status: activeJob.status,
          reason: activeJob.reason,
          gapFrom: activeJob.gap_from,
          gapTo: activeJob.gap_to,
          cursorFrom: activeJob.cursor_from,
          pagesDone: activeJob.pages_done,
          recordsDone: activeJob.records_done,
          lastError: activeJob.last_error,
          updatedAt: activeJob.updated_at,
        }
      : null,
    scheduler: {
      logIntervalMs: config.syncLogsMs,
      statusIntervalMs: config.syncStatusMs,
      accountsIntervalMs: config.syncAccountsMs,
    },
  };
}

export function getStatusSnapshot(latest = true) {
  return latest
    ? get('SELECT * FROM go_status_snapshots ORDER BY captured_at DESC LIMIT 1')
    : all('SELECT * FROM go_status_snapshots ORDER BY captured_at ASC');
}
