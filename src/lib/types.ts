import type {
  Grade,
  PenaltyItem,
  RawPageMetrics,
  ScoreBreakdown,
  ScoreCategory,
  ViewportKind,
} from '../scoring/types.ts';

export type {
  Grade,
  PenaltyItem,
  RawPageMetrics,
  ScoreBreakdown,
  ScoreCategory,
  ViewportKind,
};

export type Locale = 'en' | 'tr';

export type SiteCategory =
  | 'news'
  | 'ecommerce'
  | 'gov'
  | 'tech'
  | 'finance'
  | 'media'
  | 'education'
  | 'other';

export type SiteStatus =
  | 'pending'
  | 'active'
  | 'stale'
  | 'blocked_waf'
  | 'blocked_robots'
  | 'paywall'
  | 'error'
  | 'paused'
  | 'removed';

export type PageKind = 'home' | 'sample';

export type ScanOutcome =
  | 'ok'
  | 'blocked_waf'
  | 'blocked_robots'
  | 'paywall'
  | 'login_wall'
  | 'timeout'
  | 'error';

export type AppealKind = 'rescan' | 'correction' | 'removal' | 'other';

export type AppealState = 'open' | 'resolved' | 'dismissed';

export type OptOutReason = 'owner_request' | 'legal' | 'abuse';

export type ScanJobRequestedBy = 'admin' | 'cron' | 'appeal';

export type ScanJobState = 'queued' | 'running' | 'done' | 'failed';

export type SuggestionState =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'duplicate'
  | 'opted_out';

export type AnnotationKind = 'ad' | 'sticky' | 'popup' | 'cookie' | 'autoplay';

export interface ScanAnnotation {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: AnnotationKind;
  label_key: string;
  detail?: string;
}

export interface D1LikeRunResult {
  success?: boolean;
  meta?: {
    changes?: number;
    last_row_id?: number;
    [key: string]: unknown;
  };
}

export interface D1LikeAllResult<T = Record<string, unknown>> {
  results: T[];
  success?: boolean;
  meta?: Record<string, unknown>;
}

/**
 * Minimal structural subset of Cloudflare's `D1PreparedStatement`.
 * Overloaded `first` matches `@cloudflare/workers-types` directly.
 */
export interface D1LikePreparedStatement {
  bind(...values: unknown[]): D1LikePreparedStatement;
  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1LikeAllResult<T>>;
  run(): Promise<D1LikeRunResult>;
}

/**
 * Minimal structural subset of Cloudflare's `D1Database`.
 * `batch` is intentionally omitted from the required contract to avoid
 * contravariance conflicts with `D1Database.batch(D1PreparedStatement[])`;
 * `db.ts` invokes `batch` dynamically when present.
 */
export interface D1LikeDatabase {
  prepare(query: string): D1LikePreparedStatement;
}

export interface SiteRow {
  id: number;
  domain: string;
  display_name: string;
  category: SiteCategory;
  country: string;
  homepage_url: string;
  sample_url: string | null;
  is_published: 0 | 1;
  is_featured_top100: 0 | 1;
  status: SiteStatus;
  consecutive_failures: number;
  sample_consecutive_failures: number;
  overall_score: number | null;
  grade: Grade | null;
  score_delta: number | null;
  scoring_version: string | null;
  has_sample_page: 0 | 1;
  has_paywall: 0 | 1;
  score_ads: number | null;
  score_security: number | null;
  score_perf: number | null;
  score_layout: number | null;
  last_scanned_at: string | null;
  next_scan_at: string | null;
  scan_region: string | null;
  og_image_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScanRow {
  id: number;
  site_id: number;
  scan_group_id: string;
  page_kind: PageKind;
  viewport: ViewportKind;
  target_url: string;
  final_url: string | null;
  http_status: number | null;
  outcome: ScanOutcome;
  error_reason: string | null;
  scoring_version: string | null;
  scan_region: string | null;
  total_score: number | null;
  score_ads: number | null;
  score_security: number | null;
  score_perf: number | null;
  score_layout: number | null;
  metrics_json: string | null;
  annotations_json: string | null;
  screenshot_key: string | null;
  scanned_at: string;
}

export interface ScoreHistoryRow {
  id: number;
  site_id: number;
  scan_group_id: string;
  overall_score: number;
  score_ads: number;
  score_security: number;
  score_perf: number;
  score_layout: number;
  scoring_version: string;
  scanned_at: string;
}

export interface AppealRow {
  id: number;
  domain: string;
  kind: AppealKind;
  contact_email: string | null;
  message: string;
  ip_hash: string;
  state: AppealState;
  admin_note: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface OptOutRow {
  domain: string;
  reason: OptOutReason;
  appeal_id: number | null;
  created_at: string;
}

export interface ScanJobRow {
  id: number;
  site_id: number;
  requested_by: ScanJobRequestedBy;
  state: ScanJobState;
  attempts: number;
  last_error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SuggestionRow {
  id: number;
  url: string;
  domain: string;
  category_hint: SiteCategory | null;
  note: string | null;
  ip_hash: string;
  state: SuggestionState;
  created_at: string;
  reviewed_at: string | null;
}

export interface MetaRow {
  key: string;
  value: string;
}

export interface LeaderboardFilters {
  category?: SiteCategory;
  country?: string;
  order?: 'asc' | 'desc';
  limit?: number;
}

export interface UpsertSiteInput {
  domain: string;
  display_name: string;
  category: SiteCategory;
  country: string;
  homepage_url: string;
  sample_url?: string | null;
  is_published?: boolean | 0 | 1;
  is_featured_top100?: boolean | 0 | 1;
  status?: SiteStatus;
  next_scan_at?: string | null;
}

export interface SaveScanItemInput {
  page_kind: PageKind;
  viewport: ViewportKind;
  target_url: string;
  final_url?: string | null;
  http_status?: number | null;
  outcome: ScanOutcome;
  error_reason?: string | null;
  scoring_version?: string | null;
  scan_region?: string | null;
  total_score?: number | null;
  score_ads?: number | null;
  score_security?: number | null;
  score_perf?: number | null;
  score_layout?: number | null;
  metrics_json?: string | null;
  annotations_json?: string | null;
  screenshot_key?: string | null;
  scanned_at: string;
}

export interface SaveScanGroupInput {
  siteId: number;
  scanGroupId: string;
  scannedAt: string;
  nextScanAt: string;
  scanRegion?: string | null;
  ogImageKey?: string | null;
  scoringVersion?: string | null;
  status: SiteStatus;
  consecutiveFailures: number;
  sampleConsecutiveFailures: number;
  keepScore: boolean;
  overallScore?: number | null;
  grade?: Grade | null;
  scoreDelta?: number | null;
  hasSamplePage?: boolean | 0 | 1;
  hasPaywall?: boolean | 0 | 1;
  scoreAds?: number | null;
  scoreSecurity?: number | null;
  scorePerf?: number | null;
  scoreLayout?: number | null;
  scans: SaveScanItemInput[];
  recordHistory?: boolean;
}

export interface MarkSiteRemovedResult {
  domain: string;
  siteId: number | null;
  r2KeysToDelete: string[];
}

export interface CreateSuggestionInput {
  url: string;
  domain: string;
  category_hint?: SiteCategory | null;
  note?: string | null;
  ip_hash: string;
  state?: SuggestionState;
}

export interface CreateAppealInput {
  domain: string;
  kind: AppealKind;
  contact_email?: string | null;
  message: string;
  ip_hash: string;
}

export interface AdminStats {
  totalSites: number;
  publishedSites: number;
  statusCounts: Record<SiteStatus, number>;
  /** Count of sites in active, stale, blocked_waf, paywall, or error states. */
  measuredOrWafCount: number;
  /** Ratio `[0, 1]` of `blocked_waf` over `measuredOrWafCount` (`0` when denominator is `0`). */
  wafBlockRate: number;
  pendingSuggestions: number;
  openAppeals: number;
  queuedJobs: number;
  runningJobs: number;
  optOutCount: number;
  sampleFailureAlerts: number;
}
