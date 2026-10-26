import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const num = (key, fallback) => {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const bool = (key, fallback) => {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};

const str = (key, fallback) => {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
};

const cookieFile = str('OPENCODE_COOKIE_FILE', './data/secrets/cookie.txt');
const tlsCertFile = str('TLS_CERT_FILE', '');
const tlsKeyFile = str('TLS_KEY_FILE', '');

export const config = {
  baseUrl: str('OPENCODE_BASE_URL', 'https://opencode.ai'),
  orgId: str('OPENCODE_ORG_ID', ''),
  cookieFile: path.isAbsolute(cookieFile) ? cookieFile : path.join(ROOT, cookieFile),
  cookieFromEnv: str('OPENCODE_COOKIE', ''),

  host: str('HOST', '127.0.0.1'),
  port: num('PORT', 8787),
  allowInsecureRemote: bool('ALLOW_INSECURE_REMOTE', false),
  tlsCertFile: tlsCertFile ? (path.isAbsolute(tlsCertFile) ? tlsCertFile : path.join(ROOT, tlsCertFile)) : '',
  tlsKeyFile: tlsKeyFile ? (path.isAbsolute(tlsKeyFile) ? tlsKeyFile : path.join(ROOT, tlsKeyFile)) : '',

  dbPath: path.join(ROOT, str('DB_PATH', './data/usage.db')),

  tzDisplay: str('TZ_DISPLAY', 'Asia/Shanghai'),
  tzOffsetMinutes: num('TZ_OFFSET_MINUTES', 480),
  maskNames: bool('MASK_NAMES', true),
  sqliteTzModifier: (() => {
    const m = num('TZ_OFFSET_MINUTES', 480);
    return m >= 0 ? `+${m} minutes` : `${m} minutes`;
  })(),

  syncTickMs: num('SYNC_TICK_MS', 15_000),
  syncLogsMs: num('SYNC_LOGS_MS', 300_000),
  syncStatusMs: num('SYNC_STATUS_MS', 300_000),
  syncAccountsMs: num('SYNC_ACCOUNTS_MS', 1_800_000),
  syncOverlapMs: num('SYNC_OVERLAP_MS', 300_000),
  syncPageLimit: Math.min(num('SYNC_PAGE_LIMIT', 100), 100),
  syncPageDelayMs: num('SYNC_PAGE_DELAY_MS', 300),

  bootstrapDays: num('BOOTSTRAP_DAYS', 30),
  retentionDays: num('RETENTION_DAYS', 30),
  backfillSafetyDays: num('BACKFILL_SAFETY_DAYS', 1),

  gapThresholdMs: num('GAP_THRESHOLD_MS', 5_400_000),
  backfillChunkMs: num('BACKFILL_CHUNK_MS', 21_600_000),
  backfillMaxPagesPerTick: num('BACKFILL_MAX_PAGES_PER_TICK', 100),

  requestTimeoutMs: num('REQUEST_TIMEOUT_MS', 30_000),
  debug: bool('DEBUG', false),
};

export function log(...args) {
  const ts = new Date().toISOString();
  console.log(`[${ts}]`, ...args);
}
