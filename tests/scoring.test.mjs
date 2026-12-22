import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCORING_VERSION,
  WEIGHTS,
  computeGrade,
  scoreMetrics,
  aggregateViewportScores,
  aggregateSiteScore,
  computeScoreDelta,
} from '../src/scoring/rubric.ts';
import {
  AD_DOMAINS,
  TRACKER_DOMAINS,
  CMP_SELECTORS,
  REJECT_KEYWORDS_EN,
  REJECT_KEYWORDS_TR,
  ACCEPT_KEYWORDS_EN,
  ACCEPT_KEYWORDS_TR,
  STANDARD_CHROME_UA_DESKTOP,
  STANDARD_CHROME_UA_MOBILE,
} from '../src/scanner/blocklists.ts';

function makeCleanMetrics(overrides = {}) {
  return {
    viewport: 'desktop',
    adCoverageRatio: 0,
    hasInterstitial: false,
    hasSideGutters: false,
    adIframeCount: 0,
    adScriptCount: 0,
    cookieBanner: {
      present: false,
      hasRejectButton: false,
      isBlockingOrOversized: false,
    },
    autoplayVideoCount: 0,
    stickyChromeHeightRatio: 0.06,
    hasPaywall: false,
    isHttps: true,
    redirectsHttpToHttps: true,
    mixedContentCount: 0,
    headers: {
      hsts: true,
      csp: true,
      xContentTypeOptions: true,
      xFrameOptions: true,
      referrerPolicy: true,
      permissionsPolicy: true,
    },
    trackerDomainCount: 0,
    preConsentCookieCount: 0,
    lcpMs: 1200,
    cls: 0.01,
    ttfbMs: 200,
    transferBytes: 400 * 1024,
    requestCount: 20,
    domNodeCount: 400,
    hasHorizontalOverflow: false,
    hasViewportMeta: true,
    hasHtmlLang: true,
    totalImageCount: 5,
    imagesMissingAltCount: 0,
    baseFontSizePx: 16,
    bodyContrastRatio: 12,
    smallTapTargetCount: 0,
    contentToAdRatio: null,
    ...overrides,
  };
}

function round1(value) {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

test('exports version 1.1.0 and exact weights summing to 1', () => {
  assert.equal(SCORING_VERSION, '1.1.0');
  assert.deepEqual(WEIGHTS, { ads: 0.4, security: 0.25, perf: 0.2, layout: 0.15 });
  const sum = WEIGHTS.ads + WEIGHTS.security + WEIGHTS.perf + WEIGHTS.layout;
  assert.equal(round1(sum), 1);
});

test('clean benchmark scores >= 95 and grade A+', () => {
  const result = scoreMetrics(makeCleanMetrics());
  assert.equal(result.scoringVersion, '1.1.0');
  assert.equal(result.total, 100);
  assert.ok(result.total >= 95);
  assert.equal(result.grade, 'A+');
  assert.deepEqual(result.categories, {
    ads: 100,
    security: 100,
    perf: 100,
    layout: 100,
  });
  assert.deepEqual(result.penalties, []);
  assert.equal(result.hasPaywall, false);
});

test('heavy clutter benchmark (memurlar.net profile) scores < 40 and grade F', () => {
  const result = scoreMetrics(
    makeCleanMetrics({
      viewport: 'desktop',
      adCoverageRatio: 0.32,
      hasInterstitial: false,
      hasSideGutters: true,
      adIframeCount: 8,
      adScriptCount: 14,
      cookieBanner: {
        present: true,
        hasRejectButton: false,
        isBlockingOrOversized: true,
      },
      autoplayVideoCount: 1,
      stickyChromeHeightRatio: 0.22,
      headers: {
        hsts: false,
        csp: false,
        xContentTypeOptions: true,
        xFrameOptions: true,
        referrerPolicy: false,
        permissionsPolicy: false,
      },
      trackerDomainCount: 12,
      preConsentCookieCount: 18,
      lcpMs: 5200,
      cls: 0.32,
      ttfbMs: 1400,
      transferBytes: 6 * 1024 * 1024,
      requestCount: 160,
      domNodeCount: 3400,
      imagesMissingAltCount: 4,
      totalImageCount: 10,
      bodyContrastRatio: 3.4,
      contentToAdRatio: 0.9,
    }),
  );

  assert.ok(result.total < 40, `expected total < 40, got ${result.total}`);
  assert.equal(result.grade, 'F');
  assert.equal(result.categories.ads, 0);
  assert.ok(result.penalties.length > 0);

  for (const item of result.penalties) {
    assert.ok(['ads', 'security', 'perf', 'layout'].includes(item.category));
    assert.equal(typeof item.code, 'string');
    assert.ok(item.code.length > 0);
    assert.equal(typeof item.labelKey, 'string');
    assert.ok(item.labelKey.startsWith('penalty.'));
    assert.ok(item.pointsDeducted > 0);
    assert.ok(item.pointsDeducted <= item.cap);
  }
});

test('isolated legal KVKK/GDPR cookie banner with equal Reject deducts 0..2 pts only', () => {
  const cases = [
    { coverageRatio: 0.04, expectedMin: 98, expectedMax: 100 },
    { coverageRatio: 0.1, expectedMin: 98, expectedMax: 100 },
    { coverageRatio: 0.16, expectedMin: 98, expectedMax: 100 },
    { expectedMin: 98, expectedMax: 100 },
  ];

  for (const c of cases) {
    const cookieBanner = {
      present: true,
      hasRejectButton: true,
      isBlockingOrOversized: false,
      ...(c.coverageRatio !== undefined ? { coverageRatio: c.coverageRatio } : {}),
    };
    const result = scoreMetrics(makeCleanMetrics({ cookieBanner }));
    assert.ok(
      result.categories.ads >= c.expectedMin && result.categories.ads <= c.expectedMax,
      `expected ads in [98, 100], got ${result.categories.ads}`,
    );
    assert.ok(result.penalties.every((p) => p.code === 'cookie_banner'));
    const cookiePenalty = result.penalties[0];
    if (cookiePenalty) {
      assert.ok(cookiePenalty.pointsDeducted <= 2);
      assert.equal(cookiePenalty.cap, 12);
    }
  }
});

test('oversized or dark-pattern cookie banner without Reject deducts 12 pts only (ads === 88)', () => {
  const noReject = scoreMetrics(
    makeCleanMetrics({
      cookieBanner: {
        present: true,
        hasRejectButton: false,
        isBlockingOrOversized: true,
      },
    }),
  );
  assert.equal(noReject.categories.ads, 88);
  assert.equal(noReject.penalties.length, 1);
  assert.equal(noReject.penalties[0].category, 'ads');
  assert.equal(noReject.penalties[0].code, 'cookie_banner');
  assert.equal(noReject.penalties[0].pointsDeducted, 12);

  const blockingWithReject = scoreMetrics(
    makeCleanMetrics({
      cookieBanner: {
        present: true,
        hasRejectButton: true,
        isBlockingOrOversized: true,
      },
    }),
  );
  assert.equal(blockingWithReject.categories.ads, 88);
});

test('v1.1.0 zero-tracking informational notice with close button scores 0..2 instead of 12', () => {
  const compact = scoreMetrics(
    makeCleanMetrics({
      cookieBanner: {
        present: true,
        hasRejectButton: false,
        isBlockingOrOversized: true,
        coverageRatio: 0.046,
        hasCloseButton: true,
        blocksScroll: false,
      },
    }),
  );
  assert.equal(compact.categories.ads, 100);
  assert.equal(compact.penalties.length, 0);

  const small = scoreMetrics(
    makeCleanMetrics({
      cookieBanner: {
        present: true,
        hasRejectButton: false,
        isBlockingOrOversized: false,
        coverageRatio: 0.083,
        hasCloseButton: true,
        blocksScroll: false,
      },
    }),
  );
  assert.equal(small.categories.ads, 99);
  assert.equal(small.penalties[0].code, 'cookie_banner');
  assert.equal(small.penalties[0].pointsDeducted, 1);

  for (const override of [
    { trackerDomainCount: 1 },
    { preConsentCookieCount: 1 },
    { adScriptCount: 1 },
    { adIframeCount: 1 },
    { cookieBanner: { present: true, hasRejectButton: false, isBlockingOrOversized: true, coverageRatio: 0.046, hasCloseButton: true, blocksScroll: true } },
    { cookieBanner: { present: true, hasRejectButton: false, isBlockingOrOversized: true, coverageRatio: 0.31, hasCloseButton: true, blocksScroll: false } },
    { cookieBanner: { present: true, hasRejectButton: false, isBlockingOrOversized: true, coverageRatio: 0.046, hasCloseButton: false, blocksScroll: false } },
  ]) {
    const res = scoreMetrics(
      makeCleanMetrics({
        cookieBanner: {
          present: true,
          hasRejectButton: false,
          isBlockingOrOversized: true,
          coverageRatio: 0.046,
          hasCloseButton: true,
          blocksScroll: false,
        },
        ...override,
      }),
    );
    const cookiePen = res.penalties.find((p) => p.code === 'cookie_banner');
    assert.ok(cookiePen, `expected cookie_banner penalty for ${JSON.stringify(override)}`);
    assert.equal(cookiePen.pointsDeducted, 12, `expected 12 pts for ${JSON.stringify(override)}`);
  }
});

test('hard paywall is flagged neutrally and not penalized as ad clutter', () => {
  const result = scoreMetrics(makeCleanMetrics({ hasPaywall: true }));
  assert.equal(result.hasPaywall, true);
  assert.equal(result.categories.ads, 100);
  assert.equal(result.total, 100);
  assert.deepEqual(result.penalties, []);
});

test('missing HTTPS or failed HTTP->HTTPS redirect drops security by at least 40', () => {
  const noHttps = scoreMetrics(makeCleanMetrics({ isHttps: false }));
  assert.ok(noHttps.categories.security <= 60);
  assert.equal(noHttps.categories.security, 60);

  const noRedirect = scoreMetrics(makeCleanMetrics({ redirectsHttpToHttps: false }));
  assert.ok(noRedirect.categories.security <= 60);
  assert.equal(noRedirect.categories.security, 60);
});

test('penalty caps hold under extreme inputs and category scores match sum of itemized deductions', () => {
  const extreme = scoreMetrics(
    makeCleanMetrics({
      viewport: 'mobile',
      adCoverageRatio: 1,
      hasInterstitial: true,
      hasSideGutters: true,
      adIframeCount: 50,
      adScriptCount: 50,
      cookieBanner: {
        present: true,
        hasRejectButton: false,
        isBlockingOrOversized: true,
      },
      autoplayVideoCount: 5,
      stickyChromeHeightRatio: 0.4,
      isHttps: false,
      redirectsHttpToHttps: false,
      mixedContentCount: 12,
      headers: {
        hsts: false,
        csp: false,
        xContentTypeOptions: false,
        xFrameOptions: false,
        referrerPolicy: false,
        permissionsPolicy: false,
      },
      trackerDomainCount: 50,
      preConsentCookieCount: 50,
      lcpMs: 20000,
      cls: 2.0,
      ttfbMs: 12000,
      transferBytes: 25 * 1024 * 1024,
      requestCount: 600,
      domNodeCount: 15000,
      hasHorizontalOverflow: true,
      hasViewportMeta: false,
      hasHtmlLang: false,
      totalImageCount: 10,
      imagesMissingAltCount: 10,
      baseFontSizePx: 11,
      bodyContrastRatio: 1.2,
      smallTapTargetCount: 40,
      contentToAdRatio: 0.1,
    }),
  );

  assert.equal(extreme.total, 0);
  assert.equal(extreme.grade, 'F');
  assert.deepEqual(extreme.categories, { ads: 0, security: 0, perf: 0, layout: 0 });

  const byCode = new Map(extreme.penalties.map((p) => [p.code, p]));
  assert.equal(byCode.get('ad_coverage').pointsDeducted, 45);
  assert.equal(byCode.get('interstitial').pointsDeducted, 25);
  assert.equal(byCode.get('side_gutters').pointsDeducted, 15);
  assert.equal(byCode.get('ad_iframes').pointsDeducted, 20);
  assert.equal(byCode.get('ad_scripts').pointsDeducted, 15);
  assert.equal(byCode.get('cookie_banner').pointsDeducted, 12);
  assert.equal(byCode.get('autoplay_video').pointsDeducted, 10);
  assert.equal(byCode.get('sticky_chrome').pointsDeducted, 10);
  assert.equal(byCode.get('no_https').pointsDeducted, 40);
  assert.equal(byCode.get('mixed_content').pointsDeducted, 15);
  assert.equal(byCode.get('header_hsts').pointsDeducted, 10);
  assert.equal(byCode.get('header_csp').pointsDeducted, 10);
  assert.equal(byCode.get('header_x_content_type_options').pointsDeducted, 5);
  assert.equal(byCode.get('header_x_frame_options').pointsDeducted, 5);
  assert.equal(byCode.get('header_referrer_policy').pointsDeducted, 4);
  assert.equal(byCode.get('header_permissions_policy').pointsDeducted, 4);
  assert.equal(byCode.get('trackers').pointsDeducted, 20);
  assert.equal(byCode.get('pre_consent_cookies').pointsDeducted, 10);
  assert.equal(byCode.get('lcp').pointsDeducted, 30);
  assert.equal(byCode.get('cls').pointsDeducted, 20);
  assert.equal(byCode.get('ttfb').pointsDeducted, 15);
  assert.equal(byCode.get('transfer_size').pointsDeducted, 20);
  assert.equal(byCode.get('request_count').pointsDeducted, 15);
  assert.equal(byCode.get('dom_nodes').pointsDeducted, 10);
  assert.equal(byCode.get('horizontal_overflow').pointsDeducted, 25);
  assert.equal(byCode.get('missing_viewport_meta').pointsDeducted, 20);
  assert.equal(byCode.get('missing_html_lang').pointsDeducted, 8);
  assert.equal(byCode.get('images_missing_alt').pointsDeducted, 12);
  assert.equal(byCode.get('small_font_size').pointsDeducted, 15);
  assert.equal(byCode.get('low_contrast').pointsDeducted, 20);
  assert.equal(byCode.get('small_tap_targets').pointsDeducted, 15);
  assert.equal(byCode.get('low_content_to_ad_ratio').pointsDeducted, 15);
});

test('desktop ignores mobile-only small tap targets penalty and handles sticky threshold at 18%', () => {
  const desktop = scoreMetrics(
    makeCleanMetrics({
      viewport: 'desktop',
      smallTapTargetCount: 12,
      stickyChromeHeightRatio: 0.18,
    }),
  );
  assert.equal(desktop.categories.layout, 100);
  assert.equal(desktop.categories.ads, 100);

  const mobile = scoreMetrics(
    makeCleanMetrics({
      viewport: 'mobile',
      smallTapTargetCount: 12,
      stickyChromeHeightRatio: 0.19,
    }),
  );
  assert.equal(mobile.categories.layout, 85);
  assert.equal(mobile.categories.ads, 90);
});

test('reconciles category sub-scores with summed itemized deductions and handles null metrics', () => {
  const result = scoreMetrics(
    makeCleanMetrics({
      lcpMs: null,
      cls: null,
      ttfbMs: null,
      baseFontSizePx: null,
      bodyContrastRatio: null,
      contentToAdRatio: null,
      adCoverageRatio: 0.11,
      adIframeCount: 3,
      adScriptCount: 5,
      trackerDomainCount: 4,
      preConsentCookieCount: 3,
      transferBytes: 3.1 * 1024 * 1024,
      requestCount: 77,
      domNodeCount: 2100,
      totalImageCount: 7,
      imagesMissingAltCount: 2,
    }),
  );

  for (const cat of ['ads', 'security', 'perf', 'layout']) {
    const deducted = result.penalties
      .filter((p) => p.category === cat)
      .reduce((acc, p) => acc + p.pointsDeducted, 0);
    const expected = round1(Math.max(0, Math.min(100, 100 - deducted)));
    assert.equal(result.categories[cat], expected, `mismatch in ${cat}`);
  }
  assert.ok(Number.isFinite(result.total));
});

test('computeGrade handles exact boundaries', () => {
  const cases = [
    [100, 'A+'],
    [95, 'A+'],
    [94.9, 'A'],
    [85, 'A'],
    [84.9, 'B'],
    [70, 'B'],
    [69.9, 'C'],
    [55, 'C'],
    [54.9, 'D'],
    [40, 'D'],
    [39.9, 'F'],
    [0, 'F'],
  ];
  for (const [score, grade] of cases) {
    assert.equal(computeGrade(score), grade, `expected ${score} -> ${grade}`);
  }
});

test('computeScoreDelta returns delta on matching version and null otherwise', () => {
  assert.equal(
    computeScoreDelta(74.5, '1.0.0', { overall_score: 70, scoring_version: '1.0.0' }),
    4.5,
  );
  assert.equal(
    computeScoreDelta(66.8, '1.0.0', { overall_score: 70, scoring_version: '1.0.0' }),
    -3.2,
  );
  assert.equal(
    computeScoreDelta(70, '1.0.0', { overall_score: 70.04, scoring_version: '1.0.0' }),
    0,
  );
  assert.equal(
    computeScoreDelta(74.5, '1.0.0', { overall_score: 70, scoring_version: '1.1.0' }),
    null,
  );
  assert.equal(computeScoreDelta(74.5, '1.0.0', null), null);
});

test('aggregateSiteScore averages home and sample when present', () => {
  assert.deepEqual(aggregateSiteScore(80, 60), { overallScore: 70, hasSamplePage: true });
  assert.deepEqual(aggregateSiteScore(80, null), { overallScore: 80, hasSamplePage: false });
  assert.deepEqual(aggregateSiteScore(80.3, 60.2), { overallScore: 70.3, hasSamplePage: true });
});

test('aggregateViewportScores averages desktop and mobile only when both exist', () => {
  assert.equal(aggregateViewportScores(80, null), null);
  assert.equal(aggregateViewportScores(null, 80), null);
  assert.equal(aggregateViewportScores(null, null), null);
  assert.equal(aggregateViewportScores(80, 65), 72.5);
});

test('blocklists contain curated deduplicated global + TR domains, CMP selectors, keywords, and Chrome UAs', () => {
  for (const list of [AD_DOMAINS, TRACKER_DOMAINS]) {
    assert.ok(list.length >= 15);
    assert.equal(new Set(list).size, list.length);
    for (const domain of list) {
      assert.equal(domain, domain.toLowerCase().trim());
      assert.ok(domain.includes('.'));
    }
  }

  for (const expectedAd of [
    'doubleclick.net',
    'googlesyndication.com',
    'googletagservices.com',
    'criteo.com',
    'taboola.com',
    'outbrain.com',
    'virgul.com',
    'reklamstore.com',
  ]) {
    assert.ok(AD_DOMAINS.includes(expectedAd), `missing AD_DOMAIN: ${expectedAd}`);
  }

  for (const expectedTracker of [
    'google-analytics.com',
    'googletagmanager.com',
    'connect.facebook.net',
    'mc.yandex.ru',
    'gemius.pl',
    'hotjar.com',
    'clarity.ms',
  ]) {
    assert.ok(TRACKER_DOMAINS.includes(expectedTracker), `missing TRACKER_DOMAIN: ${expectedTracker}`);
  }

  for (const adDomain of AD_DOMAINS) {
    for (const trackerDomain of TRACKER_DOMAINS) {
      assert.equal(
        adDomain === trackerDomain ||
          adDomain.endsWith(`.${trackerDomain}`) ||
          trackerDomain.endsWith(`.${adDomain}`),
        false,
        `suffix overlap between AD_DOMAINS (${adDomain}) and TRACKER_DOMAINS (${trackerDomain})`,
      );
    }
  }

  for (const selector of [
    '#onetrust-banner-sdk',
    '#CybotCookiebotDialog',
    '#didomi-host',
    '.qc-cmp2-container',
    '[role="dialog"][aria-label*="çerez" i]',
    '[role="dialog"][aria-label*="Çerez" i]',
  ]) {
    assert.ok(CMP_SELECTORS.includes(selector), `missing CMP_SELECTOR: ${selector}`);
  }

  assert.ok(REJECT_KEYWORDS_EN.includes('reject all'));
  assert.ok(REJECT_KEYWORDS_TR.includes('reddet'));
  assert.ok(!REJECT_KEYWORDS_TR.includes('ret'));
  assert.ok(ACCEPT_KEYWORDS_EN.includes('accept all'));
  assert.ok(ACCEPT_KEYWORDS_TR.includes('kabul et'));

  assert.match(STANDARD_CHROME_UA_DESKTOP, /Mozilla\/5\.0.*Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36/);
  assert.match(STANDARD_CHROME_UA_MOBILE, /Mozilla\/5\.0.*Android.*Chrome\/\d+\.\d+\.\d+\.\d+ Mobile Safari\/537\.36/);
});
