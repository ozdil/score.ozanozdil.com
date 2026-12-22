import { MAX_GRACE_FAILURES } from './grace.ts';
import type {
  AdminStats,
  AppealRow,
  AppealState,
  CreateAppealInput,
  CreateSuggestionInput,
  D1LikeDatabase,
  D1LikePreparedStatement,
  LeaderboardFilters,
  MarkSiteRemovedResult,
  OptOutReason,
  SaveScanGroupInput,
  ScanJobRequestedBy,
  ScanJobRow,
  ScanJobState,
  ScanRow,
  ScoreHistoryRow,
  SiteCategory,
  SiteRow,
  SiteStatus,
  SuggestionRow,
  SuggestionState,
  UpsertSiteInput,
} from './types.ts';

export class OptedOutDomainError extends Error {
  readonly domain: string;

  constructor(domain: string) {
    super(`Domain is opted out and cannot be added or scanned: ${domain}`);
    this.name = 'OptedOutDomainError';
    this.domain = domain;
  }
}

const SITE_STATUSES: readonly SiteStatus[] = [
  'pending',
  'active',
  'stale',
  'blocked_waf',
  'blocked_robots',
  'paywall',
  'error',
  'paused',
  'removed',
];

const SCAN_COLUMNS = [
  'id',
  'site_id',
  'scan_group_id',
  'page_kind',
  'viewport',
  'target_url',
  'final_url',
  'http_status',
  'outcome',
  'error_reason',
  'scoring_version',
  'scan_region',
  'total_score',
  'score_ads',
  'score_security',
  'score_perf',
  'score_layout',
  'metrics_json',
  'annotations_json',
  'screenshot_key',
  'scanned_at',
].join(', ');

/** Canonicalizes a bare domain string to lowercase hostname without trailing dots or leading `www.`. */
export function normalizeDomainKey(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (!host.startsWith('[')) {
    host = host.replace(/\.+$/, '');
    host = host.replace(/^(?:www\.)+/, '');
  }
  return host;
}

function normalizeCountryCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return 'GL';
  }
  const upper = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(upper) ? upper : 'GL';
}

function toFlag(value: boolean | 0 | 1 | undefined, defaultValue: 0 | 1): 0 | 1 {
  if (value === undefined) return defaultValue;
  return value ? 1 : 0;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

async function runBatch(
  db: D1LikeDatabase,
  statements: D1LikePreparedStatement[],
): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  const maybeBatch = (
    db as { batch?: (stmts: D1LikePreparedStatement[]) => Promise<unknown[]> }
  ).batch;
  if (typeof maybeBatch === 'function') {
    await maybeBatch.call(db, statements);
    return;
  }
  for (const stmt of statements) {
    await stmt.run();
  }
}

export async function listLeaderboard(
  db: D1LikeDatabase,
  filters: LeaderboardFilters = {},
): Promise<SiteRow[]> {
  const clauses = [
    'is_published = 1',
    'is_featured_top100 = 1',
    "status IN ('active', 'stale')",
    'overall_score IS NOT NULL',
  ];
  const params: unknown[] = [];

  if (filters.category) {
    clauses.push('category = ?');
    params.push(filters.category);
  }
  if (filters.country) {
    clauses.push('country = ?');
    params.push(filters.country.trim().toUpperCase());
  }

  const direction = filters.order === 'asc' ? 'ASC' : 'DESC';
  const limit = clampLimit(filters.limit, 100, 500);
  params.push(limit);

  const sql = `
    SELECT *
    FROM sites
    WHERE ${clauses.join(' AND ')}
    ORDER BY overall_score ${direction}, domain ASC
    LIMIT ?
  `;
  const result = await db.prepare(sql).bind(...params).all<SiteRow>();
  return result.results;
}

export async function listUnmeasuredSites(db: D1LikeDatabase): Promise<SiteRow[]> {
  const sql = `
    SELECT *
    FROM sites
    WHERE is_published = 1
      AND status IN ('blocked_waf', 'blocked_robots', 'paywall', 'error', 'pending')
    ORDER BY domain ASC
  `;
  const result = await db.prepare(sql).all<SiteRow>();
  return result.results;
}

export async function getSiteByDomain(
  db: D1LikeDatabase,
  domain: string,
): Promise<SiteRow | null> {
  const canonical = normalizeDomainKey(domain);
  if (!canonical) {
    return null;
  }
  return db
    .prepare('SELECT * FROM sites WHERE domain = ? LIMIT 1')
    .bind(canonical)
    .first<SiteRow>();
}

export async function getLatestScansForSite(
  db: D1LikeDatabase,
  siteId: number,
): Promise<ScanRow[]> {
  const sql = `
    SELECT ${SCAN_COLUMNS}
    FROM (
      SELECT ${SCAN_COLUMNS},
        ROW_NUMBER() OVER (
          PARTITION BY page_kind, viewport
          ORDER BY scanned_at DESC, id DESC
        ) AS rn
      FROM scans
      WHERE site_id = ?
    )
    WHERE rn = 1
    ORDER BY
      CASE page_kind WHEN 'home' THEN 0 ELSE 1 END,
      CASE viewport WHEN 'desktop' THEN 0 ELSE 1 END
  `;
  const result = await db.prepare(sql).bind(siteId).all<ScanRow>();
  return result.results;
}

/**
 * Returns the latest complete `(desktop + mobile)` pair of valid (`outcome = 'ok'`
 * with a numeric `total_score`) scans sharing a single `scan_group_id` per
 * `page_kind`, so partial failures can never mix rows across scan groups.
 */
export async function getLatestValidScansForSite(
  db: D1LikeDatabase,
  siteId: number,
): Promise<ScanRow[]> {
  const aliasedScanColumns = SCAN_COLUMNS.split(', ')
    .map((col) => `s.${col}`)
    .join(', ');
  const sql = `
    WITH complete_groups AS (
      SELECT
        page_kind,
        scan_group_id,
        MAX(scanned_at) AS max_scanned_at,
        MAX(id) AS max_id
      FROM scans
      WHERE site_id = ?
        AND outcome = 'ok'
        AND total_score IS NOT NULL
        AND viewport IN ('desktop', 'mobile')
      GROUP BY page_kind, scan_group_id
      HAVING COUNT(DISTINCT viewport) = 2
    ),
    latest_group AS (
      SELECT
        page_kind,
        scan_group_id,
        ROW_NUMBER() OVER (
          PARTITION BY page_kind
          ORDER BY max_scanned_at DESC, max_id DESC
        ) AS rn
      FROM complete_groups
    )
    SELECT ${aliasedScanColumns}
    FROM scans s
    INNER JOIN latest_group lg
      ON lg.page_kind = s.page_kind
      AND lg.scan_group_id = s.scan_group_id
      AND lg.rn = 1
    WHERE s.site_id = ?
      AND s.outcome = 'ok'
      AND s.total_score IS NOT NULL
      AND s.viewport IN ('desktop', 'mobile')
    ORDER BY
      CASE s.page_kind WHEN 'home' THEN 0 ELSE 1 END,
      CASE s.viewport WHEN 'desktop' THEN 0 ELSE 1 END
  `;
  const result = await db.prepare(sql).bind(siteId, siteId).all<ScanRow>();
  return result.results;
}

/** Returns the most recent `limit` score history points in chronological order (`scanned_at ASC`). */
export async function getScoreHistory(
  db: D1LikeDatabase,
  siteId: number,
  limit = 52,
): Promise<ScoreHistoryRow[]> {
  const safeLimit = clampLimit(limit, 52, 260);
  const sql = `
    SELECT *
    FROM (
      SELECT *
      FROM score_history
      WHERE site_id = ?
      ORDER BY scanned_at DESC, id DESC
      LIMIT ?
    )
    ORDER BY scanned_at ASC, id ASC
  `;
  const result = await db.prepare(sql).bind(siteId, safeLimit).all<ScoreHistoryRow>();
  return result.results;
}

export async function searchSites(
  db: D1LikeDatabase,
  query: string,
  limit = 25,
): Promise<SiteRow[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }
  const canonicalExact = normalizeDomainKey(trimmed);
  const nameLike = `%${escapeLikePattern(trimmed)}%`;
  const safeLimit = clampLimit(limit, 25, 100);

  if (!canonicalExact) {
    const sql = `
      SELECT *
      FROM sites
      WHERE status != 'removed'
        AND display_name LIKE ? ESCAPE '\\'
      ORDER BY
        CASE WHEN status IN ('active', 'stale') THEN 0 ELSE 1 END,
        overall_score DESC,
        domain ASC
      LIMIT ?
    `;
    const result = await db.prepare(sql).bind(nameLike, safeLimit).all<SiteRow>();
    return result.results;
  }

  const domainLike = `%${escapeLikePattern(canonicalExact)}%`;
  const sql = `
    SELECT *
    FROM sites
    WHERE status != 'removed'
      AND (domain LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
    ORDER BY
      CASE
        WHEN domain = ? THEN 0
        WHEN status IN ('active', 'stale') THEN 1
        ELSE 2
      END,
      overall_score DESC,
      domain ASC
    LIMIT ?
  `;
  const result = await db
    .prepare(sql)
    .bind(domainLike, nameLike, canonicalExact, safeLimit)
    .all<SiteRow>();
  return result.results;
}

export async function isOptedOut(
  db: D1LikeDatabase,
  domain: string,
): Promise<boolean> {
  const canonical = normalizeDomainKey(domain);
  if (!canonical) {
    return false;
  }
  const row = await db
    .prepare('SELECT 1 AS found FROM opt_out_domains WHERE domain = ? LIMIT 1')
    .bind(canonical)
    .first<{ found: number }>();
  return row !== null;
}

export async function upsertSite(
  db: D1LikeDatabase,
  input: UpsertSiteInput,
): Promise<SiteRow> {
  const domain = normalizeDomainKey(input.domain);
  if (!domain) {
    throw new Error('Site domain must not be empty');
  }
  if (await isOptedOut(db, domain)) {
    throw new OptedOutDomainError(domain);
  }

  const country = normalizeCountryCode(input.country);
  const hasSampleUrl = input.sample_url !== undefined ? 1 : 0;
  const hasPublished = input.is_published !== undefined ? 1 : 0;
  const hasFeatured = input.is_featured_top100 !== undefined ? 1 : 0;
  const hasStatus = input.status !== undefined ? 1 : 0;

  const isPublished = toFlag(input.is_published, 1);
  const isFeatured = toFlag(input.is_featured_top100, 1);
  const status: SiteStatus = input.status ?? 'pending';

  if (status === 'removed') {
    throw new Error('Use markSiteRemoved to remove a site');
  }

  const sql = `
    INSERT INTO sites (
      domain,
      display_name,
      category,
      country,
      homepage_url,
      sample_url,
      is_published,
      is_featured_top100,
      status,
      next_scan_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(domain) DO UPDATE SET
      display_name = excluded.display_name,
      category = excluded.category,
      country = excluded.country,
      homepage_url = excluded.homepage_url,
      sample_url = CASE WHEN ? THEN excluded.sample_url ELSE sites.sample_url END,
      is_published = CASE WHEN ? THEN excluded.is_published ELSE sites.is_published END,
      is_featured_top100 = CASE WHEN ? THEN excluded.is_featured_top100 ELSE sites.is_featured_top100 END,
      status = CASE WHEN ? THEN excluded.status ELSE sites.status END,
      next_scan_at = COALESCE(excluded.next_scan_at, sites.next_scan_at),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE sites.status != 'removed'
  `;

  await db
    .prepare(sql)
    .bind(
      domain,
      input.display_name.trim(),
      input.category,
      country,
      input.homepage_url.trim(),
      input.sample_url ?? null,
      isPublished,
      isFeatured,
      status,
      input.next_scan_at ?? null,
      hasSampleUrl,
      hasPublished,
      hasFeatured,
      hasStatus,
    )
    .run();

  const row = await getSiteByDomain(db, domain);
  if (!row) {
    throw new Error(`Failed to load upserted site: ${domain}`);
  }
  if (row.status === 'removed') {
    throw new OptedOutDomainError(domain);
  }
  return row;
}

export async function saveScanGroup(
  db: D1LikeDatabase,
  result: SaveScanGroupInput,
): Promise<SiteRow> {
  const site = await db
    .prepare('SELECT * FROM sites WHERE id = ? LIMIT 1')
    .bind(result.siteId)
    .first<SiteRow>();
  if (!site) {
    throw new Error(`Site not found for id=${result.siteId}`);
  }
  if (site.status === 'removed' || (await isOptedOut(db, site.domain))) {
    throw new OptedOutDomainError(site.domain);
  }

  const statements: D1LikePreparedStatement[] = [];

  for (const scan of result.scans) {
    statements.push(
      db
        .prepare(
          `
          INSERT INTO scans (
            site_id,
            scan_group_id,
            page_kind,
            viewport,
            target_url,
            final_url,
            http_status,
            outcome,
            error_reason,
            scoring_version,
            scan_region,
            total_score,
            score_ads,
            score_security,
            score_perf,
            score_layout,
            metrics_json,
            annotations_json,
            screenshot_key,
            scanned_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM sites
            WHERE id = ? AND status != 'removed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM opt_out_domains
            WHERE domain = ?
          )
          ON CONFLICT(scan_group_id, page_kind, viewport) DO UPDATE SET
            target_url = excluded.target_url,
            final_url = excluded.final_url,
            http_status = excluded.http_status,
            outcome = excluded.outcome,
            error_reason = excluded.error_reason,
            scoring_version = excluded.scoring_version,
            scan_region = excluded.scan_region,
            total_score = excluded.total_score,
            score_ads = excluded.score_ads,
            score_security = excluded.score_security,
            score_perf = excluded.score_perf,
            score_layout = excluded.score_layout,
            metrics_json = excluded.metrics_json,
            annotations_json = excluded.annotations_json,
            screenshot_key = excluded.screenshot_key,
            scanned_at = excluded.scanned_at
        `,
        )
        .bind(
          result.siteId,
          result.scanGroupId,
          scan.page_kind,
          scan.viewport,
          scan.target_url,
          scan.final_url ?? null,
          scan.http_status ?? null,
          scan.outcome,
          scan.error_reason ?? null,
          scan.scoring_version ?? null,
          scan.scan_region ?? null,
          scan.total_score ?? null,
          scan.score_ads ?? null,
          scan.score_security ?? null,
          scan.score_perf ?? null,
          scan.score_layout ?? null,
          scan.metrics_json ?? null,
          scan.annotations_json ?? null,
          scan.screenshot_key ?? null,
          scan.scanned_at,
          result.siteId,
          site.domain,
        ),
    );
  }

  if (result.keepScore) {
    statements.push(
      db
        .prepare(
          `
          UPDATE sites
          SET status = ?,
              consecutive_failures = ?,
              sample_consecutive_failures = ?,
              last_scanned_at = ?,
              next_scan_at = ?,
              scan_region = COALESCE(?, scan_region),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ? AND status != 'removed'
        `,
        )
        .bind(
          result.status,
          result.consecutiveFailures,
          result.sampleConsecutiveFailures,
          result.scannedAt,
          result.nextScanAt,
          result.scanRegion ?? null,
          result.siteId,
        ),
    );
  } else {
    statements.push(
      db
        .prepare(
          `
          UPDATE sites
          SET status = ?,
              consecutive_failures = ?,
              sample_consecutive_failures = ?,
              overall_score = ?,
              grade = ?,
              score_delta = ?,
              scoring_version = ?,
              has_sample_page = ?,
              has_paywall = ?,
              score_ads = ?,
              score_security = ?,
              score_perf = ?,
              score_layout = ?,
              last_scanned_at = ?,
              next_scan_at = ?,
              scan_region = ?,
              og_image_key = ?,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ? AND status != 'removed'
        `,
        )
        .bind(
          result.status,
          result.consecutiveFailures,
          result.sampleConsecutiveFailures,
          result.overallScore ?? null,
          result.grade ?? null,
          result.scoreDelta ?? null,
          result.scoringVersion ?? null,
          toFlag(result.hasSamplePage, 0),
          toFlag(result.hasPaywall, 0),
          result.scoreAds ?? null,
          result.scoreSecurity ?? null,
          result.scorePerf ?? null,
          result.scoreLayout ?? null,
          result.scannedAt,
          result.nextScanAt,
          result.scanRegion ?? null,
          result.ogImageKey ?? null,
          result.siteId,
        ),
    );
  }

  const shouldInsertHistory =
    result.recordHistory !== false &&
    !result.keepScore &&
    result.status === 'active' &&
    typeof result.scoringVersion === 'string' &&
    result.scoringVersion.length > 0 &&
    isFiniteNumber(result.overallScore) &&
    isFiniteNumber(result.scoreAds) &&
    isFiniteNumber(result.scoreSecurity) &&
    isFiniteNumber(result.scorePerf) &&
    isFiniteNumber(result.scoreLayout);

  if (shouldInsertHistory) {
    // Idempotent insert even without a UNIQUE(site_id, scan_group_id) index on score_history.
    statements.push(
      db
        .prepare(
          `
          INSERT INTO score_history (
            site_id,
            scan_group_id,
            overall_score,
            score_ads,
            score_security,
            score_perf,
            score_layout,
            scoring_version,
            scanned_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM score_history
            WHERE site_id = ? AND scan_group_id = ?
          )
          AND EXISTS (
            SELECT 1 FROM sites
            WHERE id = ? AND status != 'removed'
          )
        `,
        )
        .bind(
          result.siteId,
          result.scanGroupId,
          result.overallScore,
          result.scoreAds,
          result.scoreSecurity,
          result.scorePerf,
          result.scoreLayout,
          result.scoringVersion,
          result.scannedAt,
          result.siteId,
          result.scanGroupId,
          result.siteId,
        ),
    );
  }

  await runBatch(db, statements);

  const updated = await db
    .prepare('SELECT * FROM sites WHERE id = ? LIMIT 1')
    .bind(result.siteId)
    .first<SiteRow>();
  if (!updated) {
    throw new Error(`Site disappeared after saving scan group: id=${result.siteId}`);
  }
  return updated;
}

/**
 * Permanently opts out a domain, wipes stored scores and R2 key references in D1,
 * cancels pending/running jobs, and returns deduplicated R2 object keys for callers to delete.
 */
export async function markSiteRemoved(
  db: D1LikeDatabase,
  domain: string,
  reason: OptOutReason,
  appealId?: number | null,
): Promise<MarkSiteRemovedResult> {
  const canonical = normalizeDomainKey(domain);
  if (!canonical) {
    throw new Error('Domain must not be empty');
  }

  const site = await getSiteByDomain(db, canonical);
  const keys = new Set<string>();

  if (site) {
    if (site.og_image_key) {
      keys.add(site.og_image_key);
    }
    const scanKeys = await db
      .prepare(
        'SELECT DISTINCT screenshot_key FROM scans WHERE site_id = ? AND screenshot_key IS NOT NULL',
      )
      .bind(site.id)
      .all<{ screenshot_key: string }>();
    for (const row of scanKeys.results) {
      if (row.screenshot_key) {
        keys.add(row.screenshot_key);
      }
    }
  }

  const statements: D1LikePreparedStatement[] = [
    db
      .prepare(
        `
        INSERT INTO opt_out_domains (domain, reason, appeal_id)
        VALUES (?, ?, ?)
        ON CONFLICT(domain) DO UPDATE SET
          reason = excluded.reason,
          appeal_id = COALESCE(excluded.appeal_id, opt_out_domains.appeal_id)
      `,
      )
      .bind(canonical, reason, appealId ?? null),
    db
      .prepare(
        `
        UPDATE suggestions
        SET state = 'opted_out',
            reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE domain = ? AND state = 'pending'
      `,
      )
      .bind(canonical),
  ];

  if (site) {
    statements.push(
      db
        .prepare(
          `
          UPDATE sites
          SET status = 'removed',
              is_published = 0,
              is_featured_top100 = 0,
              consecutive_failures = 0,
              sample_consecutive_failures = 0,
              overall_score = NULL,
              grade = NULL,
              score_delta = NULL,
              scoring_version = NULL,
              has_sample_page = 0,
              has_paywall = 0,
              score_ads = NULL,
              score_security = NULL,
              score_perf = NULL,
              score_layout = NULL,
              next_scan_at = NULL,
              og_image_key = NULL,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `,
        )
        .bind(site.id),
      db
        .prepare(
          `
          UPDATE scans
          SET screenshot_key = NULL,
              total_score = NULL,
              score_ads = NULL,
              score_security = NULL,
              score_perf = NULL,
              score_layout = NULL,
              metrics_json = '{}',
              annotations_json = '[]'
          WHERE site_id = ?
        `,
        )
        .bind(site.id),
      db
        .prepare('DELETE FROM score_history WHERE site_id = ?')
        .bind(site.id),
      db
        .prepare(
          `
          UPDATE scan_jobs
          SET state = 'failed',
              last_error = 'opted_out',
              finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE site_id = ? AND state IN ('queued', 'running')
        `,
        )
        .bind(site.id),
    );
  }

  await runBatch(db, statements);

  return {
    domain: canonical,
    siteId: site?.id ?? null,
    r2KeysToDelete: Array.from(keys),
  };
}

export async function enqueueScanJob(
  db: D1LikeDatabase,
  siteId: number,
  requestedBy: ScanJobRequestedBy,
): Promise<ScanJobRow> {
  const site = await db
    .prepare('SELECT id, domain, status FROM sites WHERE id = ? LIMIT 1')
    .bind(siteId)
    .first<Pick<SiteRow, 'id' | 'domain' | 'status'>>();
  if (!site) {
    throw new Error(`Site not found for id=${siteId}`);
  }
  if (site.status === 'removed' || (await isOptedOut(db, site.domain))) {
    throw new OptedOutDomainError(site.domain);
  }

  const existing = await db
    .prepare(
      `
      SELECT *
      FROM scan_jobs
      WHERE site_id = ? AND state = 'queued'
      ORDER BY id ASC
      LIMIT 1
    `,
    )
    .bind(siteId)
    .first<ScanJobRow>();
  if (existing) {
    return existing;
  }

  const inserted = await db
    .prepare(
      `
      INSERT INTO scan_jobs (site_id, requested_by, state)
      VALUES (?, ?, 'queued')
      RETURNING *
    `,
    )
    .bind(siteId, requestedBy)
    .first<ScanJobRow>();
  if (!inserted) {
    throw new Error(`Failed to enqueue scan job for site_id=${siteId}`);
  }
  return inserted;
}

export async function claimNextQueuedJobs(
  db: D1LikeDatabase,
  limit: number,
): Promise<ScanJobRow[]> {
  const safeLimit = clampLimit(limit, 2, 50);
  const result = await db
    .prepare(
      `
      UPDATE scan_jobs
      SET state = 'running',
          attempts = attempts + 1,
          started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id IN (
        SELECT j.id
        FROM scan_jobs j
        JOIN sites s ON s.id = j.site_id
        WHERE j.state = 'queued'
          AND s.status != 'removed'
          AND NOT EXISTS (
            SELECT 1 FROM opt_out_domains o WHERE o.domain = s.domain
          )
        ORDER BY j.created_at ASC, j.id ASC
        LIMIT ?
      )
      RETURNING *
    `,
    )
    .bind(safeLimit)
    .all<ScanJobRow>();

  return [...result.results].sort((a, b) => a.id - b.id);
}

export async function finishScanJob(
  db: D1LikeDatabase,
  jobId: number,
  state: 'done' | 'failed',
  error?: string | null,
): Promise<ScanJobRow | null> {
  return db
    .prepare(
      `
      UPDATE scan_jobs
      SET state = ?,
          last_error = ?,
          finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
      RETURNING *
    `,
    )
    .bind(state, error ?? null, jobId)
    .first<ScanJobRow>();
}

export async function listDueSitesForCron(
  db: D1LikeDatabase,
  limit: number,
  nowIso: string,
): Promise<SiteRow[]> {
  const safeLimit = clampLimit(limit, 2, 100);
  const result = await db
    .prepare(
      `
      SELECT s.*
      FROM sites s
      WHERE s.status NOT IN ('removed', 'paused')
        AND NOT EXISTS (
          SELECT 1 FROM opt_out_domains o WHERE o.domain = s.domain
        )
        AND NOT EXISTS (
          SELECT 1 FROM scan_jobs j
          WHERE j.site_id = s.id AND j.state IN ('queued', 'running')
        )
        AND (s.next_scan_at IS NULL OR s.next_scan_at <= ?)
      ORDER BY
        CASE WHEN s.next_scan_at IS NULL THEN 0 ELSE 1 END,
        s.next_scan_at ASC,
        s.id ASC
      LIMIT ?
    `,
    )
    .bind(nowIso, safeLimit)
    .all<SiteRow>();
  return result.results;
}

export async function createSuggestion(
  db: D1LikeDatabase,
  input: CreateSuggestionInput,
): Promise<SuggestionRow> {
  const domain = normalizeDomainKey(input.domain);
  if (!domain) {
    throw new Error('Suggestion domain must not be empty');
  }

  let state: SuggestionState = input.state ?? 'pending';
  if (input.state === undefined) {
    if (await isOptedOut(db, domain)) {
      state = 'opted_out';
    } else {
      const existing = await getSiteByDomain(db, domain);
      if (existing && existing.status !== 'removed') {
        state = 'duplicate';
      }
    }
  }

  const trimmedNote = input.note?.trim() || null;
  const inserted = await db
    .prepare(
      `
      INSERT INTO suggestions (url, domain, category_hint, note, ip_hash, state)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING *
    `,
    )
    .bind(
      input.url.trim(),
      domain,
      input.category_hint ?? null,
      trimmedNote,
      input.ip_hash,
      state,
    )
    .first<SuggestionRow>();
  if (!inserted) {
    throw new Error(`Failed to create suggestion for domain=${domain}`);
  }
  return inserted;
}

export async function createAppeal(
  db: D1LikeDatabase,
  input: CreateAppealInput,
): Promise<AppealRow> {
  const domain = normalizeDomainKey(input.domain);
  if (!domain) {
    throw new Error('Appeal domain must not be empty');
  }

  const contactEmail = input.contact_email?.trim() || null;
  const inserted = await db
    .prepare(
      `
      INSERT INTO appeals (domain, kind, contact_email, message, ip_hash, state)
      VALUES (?, ?, ?, ?, ?, 'open')
      RETURNING *
    `,
    )
    .bind(domain, input.kind, contactEmail, input.message.trim(), input.ip_hash)
    .first<AppealRow>();
  if (!inserted) {
    throw new Error(`Failed to create appeal for domain=${domain}`);
  }
  return inserted;
}

export async function listSuggestions(
  db: D1LikeDatabase,
  state?: SuggestionState,
  limit = 200,
): Promise<SuggestionRow[]> {
  const safeLimit = clampLimit(limit, 200, 500);
  if (state) {
    const result = await db
      .prepare(
        `
        SELECT *
        FROM suggestions
        WHERE state = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .bind(state, safeLimit)
      .all<SuggestionRow>();
    return result.results;
  }
  const result = await db
    .prepare(
      `
      SELECT *
      FROM suggestions
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `,
    )
    .bind(safeLimit)
    .all<SuggestionRow>();
  return result.results;
}

export async function listAppeals(
  db: D1LikeDatabase,
  state?: AppealState,
  limit = 200,
): Promise<AppealRow[]> {
  const safeLimit = clampLimit(limit, 200, 500);
  if (state) {
    const result = await db
      .prepare(
        `
        SELECT *
        FROM appeals
        WHERE state = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .bind(state, safeLimit)
      .all<AppealRow>();
    return result.results;
  }
  const result = await db
    .prepare(
      `
      SELECT *
      FROM appeals
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `,
    )
    .bind(safeLimit)
    .all<AppealRow>();
  return result.results;
}

export async function updateSuggestionState(
  db: D1LikeDatabase,
  id: number,
  state: SuggestionState,
): Promise<SuggestionRow | null> {
  return db
    .prepare(
      `
      UPDATE suggestions
      SET state = ?,
          reviewed_at = CASE WHEN ? = 'pending' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
      WHERE id = ?
      RETURNING *
    `,
    )
    .bind(state, state, id)
    .first<SuggestionRow>();
}

export async function resolveAppeal(
  db: D1LikeDatabase,
  id: number,
  state: AppealState,
  note: string | null,
  clearEmail: boolean,
): Promise<AppealRow | null> {
  const normalizedNote = note?.trim() || null;
  return db
    .prepare(
      `
      UPDATE appeals
      SET state = ?,
          admin_note = ?,
          contact_email = CASE WHEN ? THEN NULL ELSE contact_email END,
          resolved_at = CASE WHEN ? = 'open' THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END
      WHERE id = ?
      RETURNING *
    `,
    )
    .bind(state, normalizedNote, clearEmail ? 1 : 0, state, id)
    .first<AppealRow>();
}

/**
 * Computes admin overview metrics, including the Spec §8 calibration WAF block rate:
 * `blocked_waf / (active + stale + blocked_waf + paywall + error)`.
 */
export async function getAdminStats(db: D1LikeDatabase): Promise<AdminStats> {
  const statusCounts: Record<SiteStatus, number> = {
    pending: 0,
    active: 0,
    stale: 0,
    blocked_waf: 0,
    blocked_robots: 0,
    paywall: 0,
    error: 0,
    paused: 0,
    removed: 0,
  };

  const [
    statusRows,
    publishedRow,
    pendingSuggestionsRow,
    openAppealsRow,
    queuedJobsRow,
    runningJobsRow,
    optOutRow,
    sampleAlertsRow,
  ] = await Promise.all([
    db
      .prepare('SELECT status, COUNT(*) AS count FROM sites GROUP BY status')
      .all<{ status: SiteStatus; count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM sites WHERE is_published = 1 AND status != 'removed'")
      .first<{ count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM suggestions WHERE state = 'pending'")
      .first<{ count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM appeals WHERE state = 'open'")
      .first<{ count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM scan_jobs WHERE state = 'queued'")
      .first<{ count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM scan_jobs WHERE state = 'running'")
      .first<{ count: number }>(),
    db
      .prepare('SELECT COUNT(*) AS count FROM opt_out_domains')
      .first<{ count: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) AS count FROM sites WHERE status != 'removed' AND sample_consecutive_failures > ?",
      )
      .bind(MAX_GRACE_FAILURES)
      .first<{ count: number }>(),
  ]);

  let totalSites = 0;
  for (const row of statusRows.results) {
    if (SITE_STATUSES.includes(row.status)) {
      const count = Number(row.count) || 0;
      statusCounts[row.status] = count;
      totalSites += count;
    }
  }

  const measuredOrWafCount =
    statusCounts.active +
    statusCounts.stale +
    statusCounts.blocked_waf +
    statusCounts.paywall +
    statusCounts.error;

  const wafBlockRate =
    measuredOrWafCount === 0
      ? 0
      : Math.round((statusCounts.blocked_waf / measuredOrWafCount) * 10000) / 10000;

  return {
    totalSites,
    publishedSites: Number(publishedRow?.count) || 0,
    statusCounts,
    measuredOrWafCount,
    wafBlockRate,
    pendingSuggestions: Number(pendingSuggestionsRow?.count) || 0,
    openAppeals: Number(openAppealsRow?.count) || 0,
    queuedJobs: Number(queuedJobsRow?.count) || 0,
    runningJobs: Number(runningJobsRow?.count) || 0,
    optOutCount: Number(optOutRow?.count) || 0,
    sampleFailureAlerts: Number(sampleAlertsRow?.count) || 0,
  };
}

export async function getSiteById(
  db: D1LikeDatabase,
  id: number,
): Promise<SiteRow | null> {
  return db
    .prepare('SELECT * FROM sites WHERE id = ? LIMIT 1')
    .bind(id)
    .first<SiteRow>();
}

/** Lists all published `active` sites (no Top 100 filter or row cap) for `/sitemap.xml`. */
export async function listPublishedActiveSites(
  db: D1LikeDatabase,
): Promise<Array<Pick<SiteRow, 'domain' | 'last_scanned_at'>>> {
  const result = await db
    .prepare(
      `
      SELECT domain, last_scanned_at
      FROM sites
      WHERE is_published = 1 AND status = 'active'
      ORDER BY domain ASC
    `,
    )
    .all<Pick<SiteRow, 'domain' | 'last_scanned_at'>>();
  return result.results;
}

/** Returns distinct non-null screenshot R2 keys currently referenced by a site's scans. */
export async function listSiteScreenshotKeys(
  db: D1LikeDatabase,
  siteId: number,
): Promise<string[]> {
  const result = await db
    .prepare(
      'SELECT DISTINCT screenshot_key FROM scans WHERE site_id = ? AND screenshot_key IS NOT NULL',
    )
    .bind(siteId)
    .all<{ screenshot_key: string }>();
  return result.results
    .map((row) => row.screenshot_key)
    .filter((key): key is string => typeof key === 'string' && key.length > 0);
}

/** Returns the latest valid `ok` `sample` scan per viewport matching scoring version and target URL. */
export async function getLastValidSampleScans(
  db: D1LikeDatabase,
  siteId: number,
  scoringVersion: string,
  targetUrl: string,
): Promise<
  Array<
    Pick<
      ScanRow,
      | 'viewport'
      | 'total_score'
      | 'score_ads'
      | 'score_security'
      | 'score_perf'
      | 'score_layout'
      | 'screenshot_key'
    >
  >
> {
  const sql = `
    SELECT viewport, total_score, score_ads, score_security, score_perf, score_layout, screenshot_key
    FROM (
      SELECT viewport, total_score, score_ads, score_security, score_perf, score_layout, screenshot_key,
        ROW_NUMBER() OVER (PARTITION BY viewport ORDER BY scanned_at DESC, id DESC) AS rn
      FROM scans
      WHERE site_id = ?
        AND page_kind = 'sample'
        AND target_url = ?
        AND outcome = 'ok'
        AND scoring_version = ?
        AND total_score IS NOT NULL
    )
    WHERE rn = 1
  `;
  const result = await db
    .prepare(sql)
    .bind(siteId, targetUrl, scoringVersion)
    .all<
      Pick<
        ScanRow,
        | 'viewport'
        | 'total_score'
        | 'score_ads'
        | 'score_security'
        | 'score_perf'
        | 'score_layout'
        | 'screenshot_key'
      >
    >();
  return result.results;
}

export async function getMeta(
  db: D1LikeDatabase,
  key: string,
): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM meta WHERE key = ? LIMIT 1')
    .bind(key)
    .first<{ value: string }>();
  return row ? row.value : null;
}

export async function setMeta(
  db: D1LikeDatabase,
  key: string,
  value: string,
): Promise<void> {
  await db
    .prepare(
      `
      INSERT INTO meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
    )
    .bind(key, value)
    .run();
}

export interface ListAllSitesFilters {
  status?: SiteStatus;
  category?: SiteCategory;
  limit?: number;
}

export interface UpdateSitePatch {
  display_name?: string;
  category?: SiteCategory;
  country?: string;
  homepage_url?: string;
  sample_url?: string | null;
  is_published?: boolean | 0 | 1;
  is_featured_top100?: boolean | 0 | 1;
  status?: SiteStatus;
  next_scan_at?: string | null;
}

export interface DeleteSiteResult {
  deleted: boolean;
  domain: string | null;
  r2KeysToDelete: string[];
}

export async function listAllSites(
  db: D1LikeDatabase,
  filters: ListAllSitesFilters = {},
): Promise<SiteRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters.category) {
    clauses.push('category = ?');
    params.push(filters.category);
  }

  const limit = clampLimit(filters.limit, 500, 1000);
  params.push(limit);

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const result = await db
    .prepare(`SELECT * FROM sites ${where} ORDER BY domain ASC LIMIT ?`)
    .bind(...params)
    .all<SiteRow>();
  return result.results;
}

export async function updateSiteById(
  db: D1LikeDatabase,
  id: number,
  patch: UpdateSitePatch,
): Promise<SiteRow | null> {
  const existing = await getSiteById(db, id);
  if (!existing) {
    return null;
  }
  if (existing.status === 'removed' || (await isOptedOut(db, existing.domain))) {
    throw new OptedOutDomainError(existing.domain);
  }
  if (patch.status === 'removed') {
    throw new Error('Use markSiteRemoved to remove a site');
  }

  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.display_name !== undefined) {
    sets.push('display_name = ?');
    params.push(patch.display_name.trim());
  }
  if (patch.category !== undefined) {
    sets.push('category = ?');
    params.push(patch.category);
  }
  if (patch.country !== undefined) {
    sets.push('country = ?');
    params.push(normalizeCountryCode(patch.country));
  }
  if (patch.homepage_url !== undefined) {
    sets.push('homepage_url = ?');
    params.push(patch.homepage_url.trim());
  }
  if (patch.sample_url !== undefined) {
    sets.push('sample_url = ?');
    params.push(patch.sample_url === null ? null : patch.sample_url.trim());
  }
  if (patch.is_published !== undefined) {
    sets.push('is_published = ?');
    params.push(patch.is_published ? 1 : 0);
  }
  if (patch.is_featured_top100 !== undefined) {
    sets.push('is_featured_top100 = ?');
    params.push(patch.is_featured_top100 ? 1 : 0);
  }
  if (patch.status !== undefined) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  if (patch.next_scan_at !== undefined) {
    sets.push('next_scan_at = ?');
    params.push(patch.next_scan_at);
  }

  if (sets.length === 0) {
    return existing;
  }

  sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  params.push(id);

  const updated = await db
    .prepare(
      `UPDATE sites SET ${sets.join(', ')} WHERE id = ? AND status != 'removed' RETURNING *`,
    )
    .bind(...params)
    .first<SiteRow>();
  if (!updated) {
    const check = await getSiteById(db, id);
    if (check && check.status === 'removed') {
      throw new OptedOutDomainError(check.domain);
    }
    return null;
  }
  return updated;
}

export async function deleteSiteById(
  db: D1LikeDatabase,
  id: number,
): Promise<DeleteSiteResult> {
  const existing = await getSiteById(db, id);
  if (!existing) {
    return { deleted: false, domain: null, r2KeysToDelete: [] };
  }

  const keys = new Set<string>();
  if (existing.og_image_key) {
    keys.add(existing.og_image_key);
  }
  const screenshotKeys = await listSiteScreenshotKeys(db, id);
  for (const key of screenshotKeys) {
    keys.add(key);
  }

  const info = await db.prepare('DELETE FROM sites WHERE id = ?').bind(id).run();
  return {
    deleted: Number(info.meta?.changes ?? 0) > 0,
    domain: existing.domain,
    r2KeysToDelete: Array.from(keys),
  };
}

export async function listRecentJobs(
  db: D1LikeDatabase,
  state?: ScanJobState,
  limit = 100,
): Promise<ScanJobRow[]> {
  const safeLimit = clampLimit(limit, 100, 500);
  if (state) {
    const result = await db
      .prepare(
        `
        SELECT *
        FROM scan_jobs
        WHERE state = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .bind(state, safeLimit)
      .all<ScanJobRow>();
    return result.results;
  }
  const result = await db
    .prepare(
      `
      SELECT *
      FROM scan_jobs
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `,
    )
    .bind(safeLimit)
    .all<ScanJobRow>();
  return result.results;
}

export async function getSuggestionById(
  db: D1LikeDatabase,
  id: number,
): Promise<SuggestionRow | null> {
  return db
    .prepare('SELECT * FROM suggestions WHERE id = ? LIMIT 1')
    .bind(id)
    .first<SuggestionRow>();
}

export async function getAppealById(
  db: D1LikeDatabase,
  id: number,
): Promise<AppealRow | null> {
  return db
    .prepare('SELECT * FROM appeals WHERE id = ? LIMIT 1')
    .bind(id)
    .first<AppealRow>();
}


