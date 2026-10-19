import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

let cache = { mtimeMs: -1, value: '' };

/** 把多行 curl / cmd 续行合并成一行 */
function toSingleLine(text) {
  return String(text ?? '')
    .replace(/\\\r?\n/g, ' ') // bash 续行
    .replace(/\^\r?\n/g, ' ') // cmd 续行
    .replace(/\r?\n/g, ' ') // 普通换行当作空格
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从任意文本里解析 name=value 对 */
function parsePairs(text) {
  const pairs = [];
  const re = /(?:^|[;\s])([^\s;=]+)=([^;]*)/g;
  let match;
  while ((match = re.exec(text))) {
    const name = match[1].trim();
    let value = match[2].trim();
    value = value.replace(/^['"]/, '').replace(/['"]\s*$/, '').replace(/\s*['"]$/, '');
    if (name && !/^(https?|curl)$/i.test(name)) pairs.push({ name, value });
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  return pairs;
}

/**
 * 支持这些输入：
 *  - 完整 curl 命令（含 -b / --cookie，或 -H 'cookie: ...'）
 *  - 浏览器 DevTools「Copy request headers」的整段文本
 *  - 单独的 `Cookie: a=b; c=d`
 *  - 直接就是 `a=b; c=d`
 */
export function extractCookie(input) {
  const line = toSingleLine(input);
  if (!line) return { cookie: '', source: 'empty', pairs: [] };

  let candidate = null;
  let source = '原始 Cookie 字符串';

  // 1) curl -b / --cookie '...'
  let match = line.match(/(?:^|\s)(?:-b|--cookie)(?:\s+|=)(['"])([\s\S]*?)\1/i);
  if (match) {
    candidate = match[2];
    source = 'curl -b';
  }

  // 2) curl -H / --header 'cookie: ...'
  if (!candidate) {
    match = line.match(/(?:-H|--header)\s+(['"])\s*cookie\s*:\s*([\s\S]*?)\1/i);
    if (match) {
      candidate = match[2];
      source = 'curl -H cookie';
    }
  }

  // 3) 文本中任意位置的 `cookie: ...`（DevTools 请求头整段复制）
  if (!candidate) {
    match = line.match(/\bcookie\s*:\s*([\s\S]*?)(?=\s+[A-Za-z0-9-]+:\s|$)/i);
    if (match) {
      candidate = match[1];
      source = 'Cookie 请求头';
    }
  }

  // 4) 直接就是 cookie 串（可能带 "Cookie:" 前缀）
  if (!candidate) candidate = line.replace(/^\s*cookie\s*:\s*/i, '');

  const pairs = parsePairs(candidate);
  const cookie = pairs.map((p) => `${p.name}=${p.value}`).join('; ');
  return { cookie, source, pairs };
}

function looksLikeCookie(cookie) {
  const { pairs } = extractCookie(cookie);
  if (!pairs.length) return false;
  if (/(?:console_session|stripe_mid|stripe_sid|oc_locale)=/i.test(cookie)) return true;
  // 通用兜底：所有字段名都像 cookie 名，且不像 URL
  return pairs.every(
    (p) => /^[A-Za-z0-9_.\-]+$/.test(p.name) && !/:\/\//.test(p.value) && !/[?&=]/.test(p.name),
  );
}

export function isValidCookie(cookie) {
  return looksLikeCookie(cookie);
}

export function normalizeCookie(value) {
  const { cookie, source } = extractCookie(value);
  if (!looksLikeCookie(cookie)) return '';
  return cookie;
}

export function maskValue(value) {
  const v = String(value ?? '').trim();
  return v.length <= 10 ? v : `${v.slice(0, 6)}…${v.slice(-4)}`;
}

export function maskCookie(cookie) {
  return String(cookie || '').replace(/([^=;\s]+)=([^;]*)/g, (_all, name, value) => `${name}=${maskValue(value)}`);
}

export function cookieFileExists() {
  return fs.existsSync(config.cookieFile);
}

export function readCookie() {
  if (config.cookieFromEnv) return normalizeCookie(config.cookieFromEnv);
  try {
    const stat = fs.statSync(config.cookieFile);
    if (stat.mtimeMs !== cache.mtimeMs) {
      cache = {
        mtimeMs: stat.mtimeMs,
        value: normalizeCookie(fs.readFileSync(config.cookieFile, 'utf8')),
      };
    }
    return cache.value;
  } catch {
    return '';
  }
}

export function writeCookie(value) {
  const { cookie, source } = extractCookie(value);
  if (!cookie || !looksLikeCookie(cookie)) {
    throw new Error(
      '没能从内容里识别出 Cookie。请粘贴浏览器复制出来的完整 curl 命令（里面包含 -b 或 Cookie 头），或者直接粘贴 Cookie 字符串。',
    );
  }
  fs.mkdirSync(path.dirname(config.cookieFile), { recursive: true });
  const tmp = `${config.cookieFile}.tmp`;
  fs.writeFileSync(tmp, cookie, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, config.cookieFile);
  cache = { mtimeMs: -1, value: '' };
  return { cookie, source };
}

export function cookieMeta() {
  try {
    const stat = fs.statSync(config.cookieFile);
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { exists: false, mtimeMs: null, size: null };
  }
}

export function hasCookie() {
  return Boolean(readCookie());
}
