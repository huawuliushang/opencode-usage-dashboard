PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS request_logs (
  id                    TEXT PRIMARY KEY,
  request_id            TEXT,
  workspace_id          TEXT,
  category              TEXT NOT NULL,
  outcome               TEXT NOT NULL,
  started_at            INTEGER NOT NULL,
  finished_at           INTEGER,
  duration_ms           INTEGER,
  protocol              TEXT,
  product               TEXT,
  path                  TEXT,
  method                TEXT,
  stream                INTEGER,
  app                   TEXT,
  session_id            TEXT,
  user_id               TEXT,
  user_agent            TEXT,
  service_account_id    TEXT,
  service_api_key_id    TEXT,
  requested_model       TEXT,
  model                 TEXT,
  provider              TEXT,
  connection_id         TEXT,
  status_code           INTEGER,
  error_code            TEXT,
  error_message         TEXT,
  finish_reason         TEXT,
  ttft_ms               INTEGER,
  input_tokens          INTEGER,
  output_tokens         INTEGER,
  reasoning_tokens      INTEGER,
  cache_read_tokens     INTEGER,
  cache_write_tokens    INTEGER,
  cost                  REAL,
  provider_cost         REAL,
  country               TEXT,
  region                TEXT,
  city                  TEXT,
  attempt_count         INTEGER,
  attempts_json         TEXT,
  request_headers_json  TEXT,
  response_headers_json TEXT,
  metadata_json         TEXT,
  raw_json              TEXT,
  synced_at             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_started          ON request_logs(started_at);
CREATE INDEX IF NOT EXISTS idx_logs_cat_started      ON request_logs(category, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_acct_started     ON request_logs(service_account_id, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_model_started    ON request_logs(model, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_outcome_started  ON request_logs(outcome, started_at);
CREATE INDEX IF NOT EXISTS idx_logs_session          ON request_logs(session_id);

CREATE TABLE IF NOT EXISTS service_accounts (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  ip_allowlist   TEXT,
  created_at     TEXT,
  raw_json       TEXT,
  last_synced_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id                 TEXT PRIMARY KEY,
  service_account_id TEXT NOT NULL REFERENCES service_accounts(id),
  name               TEXT,
  permissions        TEXT,
  scopes_json        TEXT,
  token_hint         TEXT,
  status             TEXT,
  expires_at         TEXT,
  last_used_at       TEXT,
  created_at         TEXT,
  raw_json           TEXT,
  last_synced_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_keys_account ON api_keys(service_account_id);

CREATE TABLE IF NOT EXISTS go_status_snapshots (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at                INTEGER NOT NULL,
  subscriber_user_id         TEXT,
  product                    TEXT,
  renewal_product            TEXT,
  renewal_currency           TEXT,
  use_balance                INTEGER,
  cancel_at_period_end       INTEGER,
  renewal_stop_reason        TEXT,
  resumability               TEXT,
  renewal_pending            INTEGER,
  next_period_paid           INTEGER,
  access_starts_at           INTEGER,
  access_ends_at             INTEGER,
  five_hour_starts_at        INTEGER,
  five_hour_resets_at        INTEGER,
  five_hour_limit_microcents INTEGER,
  five_hour_used_microcents  INTEGER,
  week_starts_at             INTEGER,
  week_resets_at             INTEGER,
  week_limit_microcents      INTEGER,
  week_used_microcents       INTEGER,
  month_starts_at            INTEGER,
  month_resets_at            INTEGER,
  month_limit_microcents     INTEGER,
  month_used_microcents      INTEGER,
  upgrade_price_microcents   INTEGER,
  upgrade_currency           TEXT,
  raw_json                   TEXT
);

CREATE INDEX IF NOT EXISTS idx_go_captured ON go_status_snapshots(captured_at);

CREATE TABLE IF NOT EXISTS sync_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS color_settings (
  scope      TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backfill_jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  status        TEXT NOT NULL,
  reason        TEXT NOT NULL,
  gap_from      INTEGER NOT NULL,
  gap_to        INTEGER NOT NULL,
  cursor_from   INTEGER NOT NULL,
  pages_done    INTEGER NOT NULL DEFAULT 0,
  records_done  INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backfill_status ON backfill_jobs(status);

CREATE TABLE IF NOT EXISTS data_gaps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  gap_from     INTEGER NOT NULL,
  gap_to       INTEGER NOT NULL,
  reason       TEXT NOT NULL,
  recoverable  INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  recovered_at INTEGER
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mode        TEXT NOT NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  pages       INTEGER DEFAULT 0,
  records     INTEGER DEFAULT 0,
  status      TEXT,
  error       TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_started ON sync_runs(started_at);
