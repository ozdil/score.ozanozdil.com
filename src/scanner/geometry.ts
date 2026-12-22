/**
 * Pure viewport geometry utilities for DOM intrusion measurement.
 *
 * Uses exact coordinate compression (sweep-line over unique x-intervals)
 * clipped to `[0, width] × [0, height]` so overlapping ads, sticky banners,
 * and side gutters are never double-counted and coverage never exceeds `1.0`.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface FixedCandidate extends Rect {
  zIndex?: number;
  hasAdMarker?: boolean;
  isCookieBanner?: boolean;
  isNav?: boolean;
  tag?: string;
  id?: string;
  className?: string;
}

function isValidViewport(viewport: ViewportSize): boolean {
  return (
    Number.isFinite(viewport.width) &&
    Number.isFinite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0
  );
}

/** Clips a rectangle to `[0, viewport.width] × [0, viewport.height]`. */
export function clipRectToViewport(rect: Rect, viewport: ViewportSize): Rect | null {
  if (
    !isValidViewport(viewport) ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }

  const x1 = Math.max(0, Math.min(viewport.width, rect.x));
  const y1 = Math.max(0, Math.min(viewport.height, rect.y));
  const x2 = Math.max(0, Math.min(viewport.width, rect.x + rect.width));
  const y2 = Math.max(0, Math.min(viewport.height, rect.y + rect.height));

  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= 0 || height <= 0) {
    return null;
  }

  return { x: x1, y: y1, width, height };
}

/** Computes exact union area in CSS px² of rectangles clipped to the viewport. */
export function computeUnionArea(rects: readonly Rect[], viewport: ViewportSize): number {
  if (!isValidViewport(viewport) || rects.length === 0) {
    return 0;
  }

  const clipped: Rect[] = [];
  const xSet = new Set<number>();

  for (const rect of rects) {
    const c = clipRectToViewport(rect, viewport);
    if (!c) {
      continue;
    }
    clipped.push(c);
    xSet.add(c.x);
    xSet.add(c.x + c.width);
  }

  if (clipped.length === 0) {
    return 0;
  }

  const xs = Array.from(xSet).sort((a, b) => a - b);
  let totalArea = 0;

  for (let i = 0; i < xs.length - 1; i += 1) {
    const left = xs[i];
    const right = xs[i + 1];
    const dx = right - left;
    if (dx <= 0) {
      continue;
    }

    const intervals: Array<[number, number]> = [];
    for (const r of clipped) {
      if (r.x <= left && r.x + r.width >= right) {
        intervals.push([r.y, r.y + r.height]);
      }
    }

    if (intervals.length === 0) {
      continue;
    }

    intervals.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curStart = intervals[0][0];
    let curEnd = intervals[0][1];

    for (let j = 1; j < intervals.length; j += 1) {
      const [start, end] = intervals[j];
      if (start <= curEnd) {
        if (end > curEnd) {
          curEnd = end;
        }
      } else {
        coveredY += curEnd - curStart;
        curStart = start;
        curEnd = end;
      }
    }
    coveredY += curEnd - curStart;
    totalArea += dx * coveredY;
  }

  const viewportArea = viewport.width * viewport.height;
  return Math.min(viewportArea, Math.max(0, totalArea));
}

/** Exact union coverage ratio clamped to `[0, 1]`. */
export function computeUnionCoverageRatio(
  rects: readonly Rect[],
  viewport: ViewportSize,
): number {
  if (!isValidViewport(viewport)) {
    return 0;
  }
  const viewportArea = viewport.width * viewport.height;
  const ratio = computeUnionArea(rects, viewport) / viewportArea;
  return Math.min(1, Math.max(0, ratio));
}

/**
 * Returns `true` when a fixed/sticky top bar is a compact site header nav
 * (`< 80px` desktop, `< 64px` mobile) without ad markers.
 */
export function isCompactHeaderNav(
  rect: Rect,
  viewport: ViewportSize,
  hasAdMarker: boolean,
): boolean {
  if (hasAdMarker) {
    return false;
  }
  const clipped = clipRectToViewport(rect, viewport);
  if (!clipped) {
    return false;
  }
  const maxHeight = viewport.width >= 768 ? 80 : 64;
  return clipped.y <= 8 && clipped.height < maxHeight && clipped.width >= viewport.width * 0.5;
}

/**
 * Detects flanking side-gutter / skin ad strips on desktop-width viewports.
 *
 * Dual left+right tall vertical strips (e.g. `memurlar.net` `160×600` layout)
 * are flagged even without class-name markers, while narrow scrollbars,
 * small floating widgets, squat boxes, navbars, and cookie banners are ignored.
 * A single-sided strip is flagged only when `hasAdMarker` is `true` to avoid
 * false positives on documentation sidebars.
 */
export function detectSideGutters(
  candidates: readonly FixedCandidate[],
  viewportWidth: number,
  viewportHeight: number,
): FixedCandidate[] {
  const viewport: ViewportSize = { width: viewportWidth, height: viewportHeight };
  if (!isValidViewport(viewport) || viewportWidth < 768) {
    return [];
  }

  const minHeight = Math.max(250, viewportHeight * 0.4);
  const minWidth = 60;
  const maxWidth = viewportWidth * 0.32;
  const edgeMargin = Math.max(40, viewportWidth * 0.08);

  const leftStrips: FixedCandidate[] = [];
  const rightStrips: FixedCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.isCookieBanner || candidate.isNav) {
      continue;
    }

    const clipped = clipRectToViewport(candidate, viewport);
    if (!clipped) {
      continue;
    }

    if (
      clipped.width < minWidth ||
      clipped.width > maxWidth ||
      clipped.height < minHeight ||
      clipped.height < clipped.width * 1.5
    ) {
      continue;
    }

    const distLeft = clipped.x;
    const distRight = viewportWidth - (clipped.x + clipped.width);

    if (distLeft <= edgeMargin && clipped.x + clipped.width <= viewportWidth * 0.42) {
      leftStrips.push(candidate);
    } else if (distRight <= edgeMargin && clipped.x >= viewportWidth * 0.58) {
      rightStrips.push(candidate);
    }
  }

  if (leftStrips.length > 0 && rightStrips.length > 0) {
    return [...leftStrips, ...rightStrips];
  }

  return [...leftStrips, ...rightStrips].filter((strip) => strip.hasAdMarker === true);
}
