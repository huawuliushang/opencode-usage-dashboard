import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, log } from './config.js';

const AUTH_FILE = path.join(ROOT, 'data', 'secrets', 'auth.json');

function randomPassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function readFileAuth() {
  try {
    const json = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (json.user && json.password) return json;
  } catch {
    // ignore
  }
  return null;
}

function writeFileAuth(data) {
  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function resolveAuth() {
  const enabledFlag = process.env.AUTH_ENABLED;
  if (enabledFlag !== undefined && ['0', 'false', 'no', 'off'].includes(enabledFlag.toLowerCase())) {
    return { enabled: false, user: null, password: null, source: 'disabled' };
  }

  const envUser = process.env.AUTH_USER;
  const envPassword = process.env.AUTH_PASSWORD;
  if (envUser && envPassword) {
    return { enabled: true, user: envUser, password: envPassword, source: 'env' };
  }

  const fromFile = readFileAuth();
  if (fromFile) {
    return { enabled: true, user: fromFile.user, password: fromFile.password, source: 'file' };
  }

  const generated = { user: 'admin', password: randomPassword(), createdAt: new Date().toISOString() };
  writeFileAuth(generated);
  log('==================================================');
  log('未配置登录账号，已自动生成（保存在 data/secrets/auth.json）：');
  log(`  用户名: ${generated.user}`);
  log(`  密码:   ${generated.password}`);
  log('可通过 .env 的 AUTH_USER / AUTH_PASSWORD 覆盖，或删除该文件重新生成。');
  log('==================================================');
  return { enabled: true, user: generated.user, password: generated.password, source: 'generated' };
}

export const auth = resolveAuth();

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function verifyCredentials(user, password) {
  if (!auth.enabled) return true;
  if (typeof user !== 'string' || typeof password !== 'string') return false;
  const userOk = safeEqual(user, auth.user);
  const passOk = safeEqual(password, auth.password);
  return userOk && passOk;
}

export function parseBasicHeader(header) {
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Basic\s+(.+)$/i);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx === -1) return null;
    return { user: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

export function authInfo() {
  return {
    enabled: auth.enabled,
    user: auth.enabled ? auth.user : null,
    source: auth.source,
  };
}
