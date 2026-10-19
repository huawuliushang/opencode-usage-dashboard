import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
const schemaFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql');
db.exec(fs.readFileSync(schemaFile, 'utf8'));

function normalize(params) {
  return params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

export function all(sql, ...params) {
  return db.prepare(sql).all(...normalize(params));
}

export function get(sql, ...params) {
  return db.prepare(sql).get(...normalize(params));
}

export function run(sql, ...params) {
  return db.prepare(sql).run(...normalize(params));
}

export function exec(sql) {
  return db.exec(sql);
}

export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

export function getState(key, fallback = null) {
  const row = get('SELECT value FROM sync_state WHERE key = ?', key);
  return row ? row.value : fallback;
}

export function setState(key, value, now = Date.now()) {
  run(
    `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value === null || value === undefined ? null : String(value),
    now,
  );
}

export function closeDb() {
  try {
    db.close();
  } catch {
    // ignore
  }
}

export const tz = config.sqliteTzModifier;
