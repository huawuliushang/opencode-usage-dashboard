import { getState, setState } from '../db/index.js';
import { cookieMeta, hasCookie } from '../opencode/cookie.js';
import { AuthError, validateAuth } from '../opencode/client.js';
import { log } from '../config.js';

export function getAuthState() {
  return {
    status: getState('auth_status', 'unknown'),
    checkedAt: Number(getState('auth_checked_at', 0)) || null,
    expiredAt: Number(getState('auth_expired_at', 0)) || null,
    cookieMtime: Number(getState('auth_cookie_mtime', 0)) || null,
    lastError: getState('auth_error', null),
    hasCookie: hasCookie(),
    cookie: cookieMeta(),
  };
}

export function recordAuthOk() {
  const now = Date.now();
  const previous = getState('auth_status', 'unknown');
  setState('auth_status', 'ok', now);
  setState('auth_checked_at', now, now);
  setState('auth_error', null, now);
  if (previous === 'expired') log('Cookie 已恢复，准备回填缺口');
  return previous === 'expired';
}

export function recordAuthExpired(error) {
  const now = Date.now();
  const meta = cookieMeta();
  setState('auth_status', 'expired', now);
  setState('auth_checked_at', now, now);
  setState('auth_expired_at', now, now);
  setState('auth_cookie_mtime', meta.mtimeMs ?? 0, now);
  setState('auth_error', String(error?.message || error || '认证失败').slice(0, 500), now);
  log('Cookie 已失效:', error?.message || error);
}

/**
 * 确保当前 Cookie 可用。
 * - 正常状态直接通过；
 * - expired 时，只有 Cookie 文件发生变化（或 force）才会重新校验，避免每 15 秒撞接口。
 */
export async function ensureAuth({ force = false } = {}) {
  if (!hasCookie()) {
    if (getState('auth_status', 'unknown') !== 'expired') {
      recordAuthExpired(new AuthError('未配置 Cookie'));
    }
    return false;
  }

  const status = getState('auth_status', 'unknown');
  if (status === 'ok' && !force) return true;

  if (status === 'expired' && !force) {
    const meta = cookieMeta();
    const expiredMtime = Number(getState('auth_cookie_mtime', 0));
    if (meta.mtimeMs && meta.mtimeMs !== expiredMtime) {
      log('检测到 Cookie 文件已更新，重新校验');
    } else {
      return false;
    }
  }

  try {
    await validateAuth();
    recordAuthOk();
    return true;
  } catch (err) {
    if (err instanceof AuthError) {
      recordAuthExpired(err);
    } else {
      // 网络/5xx 不代表 Cookie 失效，保留原状态
      log('Cookie 校验暂时失败（非认证错误）:', err.message);
    }
    return status === 'ok' ? true : false;
  }
}
