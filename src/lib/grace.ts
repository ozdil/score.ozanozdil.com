import type { ScanOutcome, SiteStatus } from './types.ts';

/** Maximum consecutive transient failures held before dropping a score or sample page. */
export const MAX_GRACE_FAILURES = 2 as const;

export interface SiteFailureInput {
  status: SiteStatus;
  consecutiveFailures: number;
  hasValidScore: boolean;
}

export interface SiteFailureState {
  status: SiteStatus;
  consecutiveFailures: number;
  keepScore: boolean;
}

export interface SampleFailureState {
  sampleFailures: number;
  holdPreviousSampleScore: boolean;
  shouldAlert: boolean;
}

function sanitizeFailures(count: number): number {
  if (!Number.isFinite(count) || count < 0) {
    return 0;
  }
  return Math.floor(count);
}

/**
 * Transitions site status and score retention according to Spec §8 grace rules:
 * - `removed` sites never revert automatically.
 * - `ok` restores `active` and clears failure count.
 * - `blocked_robots`, `paywall`, and `login_wall` transition immediately with `keepScore = false`.
 * - Transient failures (`blocked_waf`, `timeout`, `error`) hold a valid prior score as `stale`
 *   for up to 2 consecutive failures; the 3rd transitions to `blocked_waf` / `error`.
 */
export function nextSiteFailureState(
  current: SiteFailureInput,
  outcome: ScanOutcome,
): SiteFailureState {
  const failures = sanitizeFailures(current.consecutiveFailures);

  if (current.status === 'removed') {
    return {
      status: 'removed',
      consecutiveFailures: failures,
      keepScore: false,
    };
  }

  if (outcome === 'ok') {
    return {
      status: 'active',
      consecutiveFailures: 0,
      keepScore: false,
    };
  }

  if (outcome === 'blocked_robots') {
    return {
      status: 'blocked_robots',
      consecutiveFailures: 0,
      keepScore: false,
    };
  }

  if (outcome === 'paywall' || outcome === 'login_wall') {
    return {
      status: 'paywall',
      consecutiveFailures: 0,
      keepScore: false,
    };
  }

  const nextFailures = failures + 1;
  const terminalStatus: SiteStatus = outcome === 'blocked_waf' ? 'blocked_waf' : 'error';

  if (current.hasValidScore && nextFailures <= MAX_GRACE_FAILURES) {
    return {
      status: 'stale',
      consecutiveFailures: nextFailures,
      keepScore: true,
    };
  }

  return {
    status: terminalStatus,
    consecutiveFailures: nextFailures,
    keepScore: false,
  };
}

/**
 * Transitions optional `sample_url` failure counter.
 * Holds the previous valid sample score for up to 2 consecutive transient failures;
 * on the 3rd, stops holding and flags `shouldAlert = true` for `/admin`.
 */
export function nextSampleFailureState(
  currentFailures: number,
  outcome: ScanOutcome,
): SampleFailureState {
  const failures = sanitizeFailures(currentFailures);

  if (
    outcome === 'ok' ||
    outcome === 'blocked_robots' ||
    outcome === 'paywall' ||
    outcome === 'login_wall'
  ) {
    return {
      sampleFailures: 0,
      holdPreviousSampleScore: false,
      shouldAlert: false,
    };
  }

  const sampleFailures = failures + 1;
  const holdPreviousSampleScore = sampleFailures <= MAX_GRACE_FAILURES;

  return {
    sampleFailures,
    holdPreviousSampleScore,
    shouldAlert: !holdPreviousSampleScore,
  };
}
