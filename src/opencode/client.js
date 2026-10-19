import { config } from '../config.js';
import { readCookie } from './cookie.js';

export class AuthError extends Error {
  constructor(message, status = 401) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildUrl(pathname, query) {
  const url = new URL(pathname, config.baseUrl);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

async function once(pathname, query) {
  const cookie = readCookie();
  if (!cookie) throw new AuthError('未配置 Cookie');

  const url = buildUrl(pathname, query);
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(config.requestTimeoutMs),
      headers: {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'cache-control': 'no-cache',
        cookie,
        pragma: 'no-cache',
        referer: `${config.baseUrl}/console/${config.orgId}/logs`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) opencode-usage/1.0',
        'x-org-id': config.orgId,
      },
    });
  } catch (err) {
    const cause = err?.cause?.code || err?.code || err?.message || 'network error';
    throw new ApiError(`请求失败: ${cause}`, 0, null);
  }

  const contentType = String(response.headers.get('content-type') || '');
  const status = response.status;

  if (status >= 300 && status < 400) {
    const location = response.headers.get('location') || '';
    if (/login|auth|signin|session/i.test(location)) {
      throw new AuthError(`登录已失效（重定向到 ${location}）`, status);
    }
    throw new ApiError(`意外的重定向: ${location || status}`, status, null);
  }

  if (status === 401 || status === 403) {
    throw new AuthError(`登录已失效（HTTP ${status}）`, status);
  }

  if (contentType.includes('text/html')) {
    throw new AuthError('接口返回了登录页 HTML，Cookie 已失效', status);
  }

  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    const body = text.slice(0, 500);
    throw new ApiError(`HTTP ${status}: ${body || response.statusText}`, status, json);
  }

  if (!json) throw new ApiError(`响应不是 JSON（HTTP ${status}）`, status, text.slice(0, 500));
  return json;
}

async function request(pathname, query, { retries = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await once(pathname, query);
    } catch (err) {
      lastError = err;
      if (err instanceof AuthError) throw err;
      const status = err instanceof ApiError ? err.status : 0;
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt === retries) throw err;
      await sleep(1000 * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function requestLogs({ since, until, category, limit = config.syncPageLimit }) {
  return request('/console/api/request-logs', {
    since,
    until,
    category,
    limit: Math.min(limit, 100),
  });
}

export async function getServiceAccounts({ page = 1, pageSize = 100 } = {}) {
  return request('/console/api/service-accounts', { page, pageSize });
}

export async function getGoStatus() {
  return request('/console/api/go/status');
}

export async function validateAuth() {
  await getGoStatus();
  return true;
}
