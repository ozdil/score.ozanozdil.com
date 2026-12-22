-- v1.1 Buy Me a Coffee credit requests & idempotent webhook ledger.
-- Zero PII stored: supporter_email and supporter_name are intentionally omitted.

CREATE TABLE IF NOT EXISTS scan_requests (
  code TEXT PRIMARY KEY,
  target_url TEXT NOT NULL,
  domain TEXT NOT NULL,
  site_id INTEGER,
  state TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK (
    state IN (
      'awaiting_payment',
      'credited',
      'queued',
      'running',
      'done',
      'credit_available',
      'refunded',
      'expired'
    )
  ),
  credits_total INTEGER NOT NULL DEFAULT 0 CHECK (credits_total >= 0),
  credits_used INTEGER NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  result_status TEXT,
  result_score REAL,
  result_grade TEXT,
  scan_group_id TEXT,
  is_private_site INTEGER NOT NULL DEFAULT 0 CHECK (is_private_site IN (0, 1)),
  ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT,
  expires_at TEXT,
  FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_scan_requests_state_time
  ON scan_requests (state, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_scan_requests_domain
  ON scan_requests (domain);
CREATE INDEX IF NOT EXISTS idx_scan_requests_expires
  ON scan_requests (expires_at);
CREATE INDEX IF NOT EXISTS idx_scan_requests_site
  ON scan_requests (site_id);

CREATE TABLE IF NOT EXISTS bmc_events (
  event_id TEXT PRIMARY KEY,
  bmc_payment_id TEXT UNIQUE,
  event_type TEXT NOT NULL,
  request_code TEXT,
  coffee_count INTEGER NOT NULL DEFAULT 0 CHECK (coffee_count >= 0),
  amount REAL,
  currency TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('credited', 'unmatched', 'refunded', 'ignored_test', 'ignored_type')
  ),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (request_code) REFERENCES scan_requests (code) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_bmc_events_code
  ON bmc_events (request_code);
CREATE INDEX IF NOT EXISTS idx_bmc_events_status_time
  ON bmc_events (status, created_at DESC);

UPDATE meta SET value = '2' WHERE key = 'schema_version';
