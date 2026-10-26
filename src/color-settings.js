import { get, run } from './db/index.js';

const SCOPE = 'global';
// 与 web/app.js 的 CHART_THEMES 键保持一致
const CHART_THEME_KEYS = new Set(['default', 'cool', 'warm', 'vivid', 'pastel', 'nord', 'candy']);
const MAX_ENTRIES = 500;
const MAX_KEY_LENGTH = 200;

function normalizeHex(value) {
  const v = String(value ?? '').trim();
  if (/^#[0-9a-f]{3}$/i.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toUpperCase();
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : null;
}

function sanitizeMap(source) {
  if (source === undefined || source === null) return {};
  if (typeof source !== 'object' || Array.isArray(source)) throw new Error('颜色映射必须是对象');
  const entries = Object.entries(source);
  if (entries.length > MAX_ENTRIES) throw new Error(`颜色条目不能超过 ${MAX_ENTRIES} 个`);
  const out = {};
  for (const [key, value] of entries) {
    const k = String(key).trim();
    if (!k || k.length > MAX_KEY_LENGTH) throw new Error('颜色条目的名称不合法');
    const color = normalizeHex(value);
    if (!color) throw new Error(`颜色值不合法：${k}`);
    out[k] = color;
  }
  return out;
}

export function normalizeColorSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请求体必须是对象');
  const primary = input.primary ? normalizeHex(input.primary) : '';
  if (input.primary && !primary) throw new Error('主色格式不合法');
  const chartTheme = input.chartTheme === undefined ? 'default' : String(input.chartTheme);
  if (!CHART_THEME_KEYS.has(chartTheme)) throw new Error('未知的配色主题');
  return {
    primary,
    accounts: sanitizeMap(input.accounts),
    models: sanitizeMap(input.models),
    chartTheme,
  };
}

export function readColorSettings() {
  const row = get('SELECT value, updated_at FROM color_settings WHERE scope = ?', SCOPE);
  if (!row) return { settings: null, updatedAt: null };
  try {
    return { settings: JSON.parse(row.value), updatedAt: row.updated_at };
  } catch {
    return { settings: null, updatedAt: row.updated_at };
  }
}

export function writeColorSettings(input, now = Date.now()) {
  const settings = normalizeColorSettings(input);
  run(
    `INSERT INTO color_settings (scope, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    SCOPE,
    JSON.stringify(settings),
    now,
  );
  return { settings, updatedAt: now };
}
