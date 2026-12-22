-- score.ozanozdil.com D1 schema (score-db)
-- Canonical site identity (sites.domain) is normalized lowercase hostname minus leading "www."
-- Subdomains such as news.ycombinator.com and developer.mozilla.org are preserved.

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (
    category IN ('news', 'ecommerce', 'gov', 'tech', 'finance', 'media', 'education', 'other')
  ),
  country TEXT NOT NULL CHECK (length(country) = 2),
  homepage_url TEXT NOT NULL,
  sample_url TEXT,
  is_published INTEGER NOT NULL DEFAULT 1 CHECK (is_published IN (0, 1)),
  is_featured_top100 INTEGER NOT NULL DEFAULT 1 CHECK (is_featured_top100 IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN (
      'pending',
      'active',
      'stale',
      'blocked_waf',
      'blocked_robots',
      'paywall',
      'error',
      'paused',
      'removed'
    )
  ),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  sample_consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (sample_consecutive_failures >= 0),
  overall_score REAL CHECK (overall_score IS NULL OR (overall_score >= 0 AND overall_score <= 100)),
  grade TEXT CHECK (grade IS NULL OR grade IN ('A+', 'A', 'B', 'C', 'D', 'F')),
  score_delta REAL,
  scoring_version TEXT,
  has_sample_page INTEGER NOT NULL DEFAULT 0 CHECK (has_sample_page IN (0, 1)),
  has_paywall INTEGER NOT NULL DEFAULT 0 CHECK (has_paywall IN (0, 1)),
  score_ads REAL CHECK (score_ads IS NULL OR (score_ads >= 0 AND score_ads <= 100)),
  score_security REAL CHECK (score_security IS NULL OR (score_security >= 0 AND score_security <= 100)),
  score_perf REAL CHECK (score_perf IS NULL OR (score_perf >= 0 AND score_perf <= 100)),
  score_layout REAL CHECK (score_layout IS NULL OR (score_layout >= 0 AND score_layout <= 100)),
  last_scanned_at TEXT,
  next_scan_at TEXT,
  scan_region TEXT,
  og_image_key TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_sites_leaderboard
  ON sites (is_published, status, overall_score DESC);
CREATE INDEX IF NOT EXISTS idx_sites_filter
  ON sites (category, country);
CREATE INDEX IF NOT EXISTS idx_sites_next_scan
  ON sites (next_scan_at);

CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  scan_group_id TEXT NOT NULL,
  page_kind TEXT NOT NULL CHECK (page_kind IN ('home', 'sample')),
  viewport TEXT NOT NULL CHECK (viewport IN ('desktop', 'mobile')),
  target_url TEXT NOT NULL,
  final_url TEXT,
  http_status INTEGER,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('ok', 'blocked_waf', 'blocked_robots', 'paywall', 'login_wall', 'timeout', 'error')
  ),
  error_reason TEXT,
  scoring_version TEXT,
  scan_region TEXT,
  total_score REAL CHECK (total_score IS NULL OR (total_score >= 0 AND total_score <= 100)),
  score_ads REAL CHECK (score_ads IS NULL OR (score_ads >= 0 AND score_ads <= 100)),
  score_security REAL CHECK (score_security IS NULL OR (score_security >= 0 AND score_security <= 100)),
  score_perf REAL CHECK (score_perf IS NULL OR (score_perf >= 0 AND score_perf <= 100)),
  score_layout REAL CHECK (score_layout IS NULL OR (score_layout >= 0 AND score_layout <= 100)),
  metrics_json TEXT,
  annotations_json TEXT,
  screenshot_key TEXT,
  scanned_at TEXT NOT NULL,
  UNIQUE (scan_group_id, page_kind, viewport),
  FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_scans_site_time
  ON scans (site_id, scanned_at DESC);
CREATE INDEX IF NOT EXISTS idx_scans_group
  ON scans (scan_group_id);

CREATE TABLE IF NOT EXISTS score_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  scan_group_id TEXT NOT NULL,
  overall_score REAL NOT NULL CHECK (overall_score >= 0 AND overall_score <= 100),
  score_ads REAL NOT NULL CHECK (score_ads >= 0 AND score_ads <= 100),
  score_security REAL NOT NULL CHECK (score_security >= 0 AND score_security <= 100),
  score_perf REAL NOT NULL CHECK (score_perf >= 0 AND score_perf <= 100),
  score_layout REAL NOT NULL CHECK (score_layout >= 0 AND score_layout <= 100),
  scoring_version TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_score_history_site_time
  ON score_history (site_id, scanned_at DESC);
CREATE INDEX IF NOT EXISTS idx_score_history_site_version
  ON score_history (site_id, scoring_version, scanned_at DESC);

CREATE TABLE IF NOT EXISTS appeals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rescan', 'correction', 'removal', 'other')),
  contact_email TEXT,
  message TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved', 'dismissed')),
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_appeals_state_time
  ON appeals (state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_appeals_domain
  ON appeals (domain);

CREATE TABLE IF NOT EXISTS opt_out_domains (
  domain TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('owner_request', 'legal', 'abuse')),
  appeal_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (appeal_id) REFERENCES appeals (id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS scan_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  requested_by TEXT NOT NULL CHECK (requested_by IN ('admin', 'cron', 'appeal')),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT,
  FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_scan_jobs_queue
  ON scan_jobs (state, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_scan_jobs_site
  ON scan_jobs (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  domain TEXT NOT NULL,
  category_hint TEXT CHECK (
    category_hint IS NULL OR
    category_hint IN ('news', 'ecommerce', 'gov', 'tech', 'finance', 'media', 'education', 'other')
  ),
  note TEXT,
  ip_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'approved', 'rejected', 'duplicate', 'opted_out')
  ),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_suggestions_state_time
  ON suggestions (state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_suggestions_domain
  ON suggestions (domain);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');
