import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const FILE = path.join(ROOT, 'data', 'color-defaults.json');

function normalizeHex(value) {
  const v = String(value ?? '').trim();
  if (/^#[0-9a-f]{3}$/i.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toUpperCase();
  return /^#[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : null;
}

function pickColors(source) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const [key, value] of Object.entries(source)) {
    const color = normalizeHex(value);
    if (color) out[String(key)] = color;
  }
  return out;
}

export function readColorDefaults() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { accounts: pickColors(data.accounts), models: pickColors(data.models) };
  } catch {
    return { accounts: {}, models: {} };
  }
}
