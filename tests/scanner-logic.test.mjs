import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeUnionArea,
  computeUnionCoverageRatio,
  detectSideGutters,
  isCompactHeaderNav,
} from '../src/scanner/geometry.ts';
import {
  classifyCookieBanner,
  classifyConsentButtonText,
  classifyHost,
  detectPaywallOrLoginWall,
  detectWafChallenge,
  isCookieBannerText,
} from '../src/scanner/detectors.ts';
import {
  buildAnnotationsFromProbe,
  buildProbeScript,
} from '../src/scanner/probe-script.ts';
import { escapeHtml, renderOgCardHtml } from '../src/scanner/og-card.ts';
import {
  classifyObservedRequests,
  createSingleFlightBrowserGetter,
  extractColoFromCfRay,
  handleGuardedRoute,
  parseSecurityHeaders,
  probeHttp,
  resolveEffectiveSecurityHeaders,
} from '../src/scanner/engine.ts';
import { SsrfBlockedError } from '../src/scanner/ssrf.ts';

// ---------------------------------------------------------------------------
// Geometry tests
// ---------------------------------------------------------------------------

test('computeUnionCoverageRatio computes exact union without double-counting overlap', () => {
  const viewport = { width: 1440, height: 900 };
  const leftGutter = { x: 0, y: 0, width: 200, height: 900 };
  const bottomBanner = { x: 0, y: 750, width: 1440, height: 150 };

  const expectedArea = 200 * 900 + 1440 * 150 - 200 * 150;
  const expectedRatio = expectedArea / (1440 * 900);

  assert.equal(computeUnionArea([leftGutter, bottomBanner], viewport), expectedArea);
  assert.ok(
    Math.abs(computeUnionCoverageRatio([leftGutter, bottomBanner], viewport) - expectedRatio) <
      1e-12,
  );
});

test('computeUnionCoverageRatio caps double full-screen layers and clips out-of-bounds rects at 1.0', () => {
  const viewport = { width: 1440, height: 900 };
  const ratio = computeUnionCoverageRatio(
    [
      { x: -100, y: -50, width: 2000, height: 1200 },
      { x: 0, y: 0, width: 1440, height: 900 },
    ],
    viewport,
  );
  assert.equal(ratio, 1);
  assert.equal(computeUnionArea([], viewport), 0);
  assert.equal(
    computeUnionCoverageRatio(
      [
        { x: 1500, y: 0, width: 200, height: 900 },
        { x: 0, y: 0, width: 0, height: 200 },
        { x: Number.NaN, y: 0, width: 100, height: 100 },
      ],
      viewport,
    ),
    0,
  );
});

test('computeUnionArea handles three overlapping rectangles accurately', () => {
  const viewport = { width: 100, height: 100 };
  const rects = [
    { x: 10, y: 10, width: 40, height: 40 }, // [10,50]x[10,50] = 1600
    { x: 30, y: 30, width: 40, height: 40 }, // [30,70]x[30,70] = 1600 (overlap 20x20=400)
    { x: 20, y: 20, width: 30, height: 30 }, // completely inside union of rect1 and rect2? [20,50]x[20,50]: [30,50]x[30,50] in r2, rest in r1 -> 0 extra!
  ];
  assert.equal(computeUnionArea(rects, viewport), 2800);
});

test('detectSideGutters catches dual left+right 160x600 strips and ignores narrow/widget/nav elements', () => {
  const candidates = [
    { x: 0, y: 120, width: 160, height: 600, zIndex: 10 },
    { x: 1280, y: 120, width: 160, height: 600, zIndex: 10 },
    { x: 1424, y: 0, width: 16, height: 600, zIndex: 20 }, // scrollbar
    { x: 1370, y: 820, width: 48, height: 48, zIndex: 30 }, // floating widget
    { x: 0, y: 300, width: 160, height: 120, zIndex: 10 }, // squat box
    { x: 0, y: 0, width: 220, height: 800, zIndex: 5, isNav: true }, // sidebar nav
    { x: 1220, y: 0, width: 220, height: 800, zIndex: 5, isCookieBanner: true }, // CMP
  ];

  const found = detectSideGutters(candidates, 1440, 900);
  assert.equal(found.length, 2);
  assert.equal(found[0].x, 0);
  assert.equal(found[1].x, 1280);

  // Mobile viewport never reports side gutters
  assert.equal(detectSideGutters(candidates, 390, 844).length, 0);
});

test('detectSideGutters flags single vertical strip only when marked as ad', () => {
  const nonAdSidebar = [{ x: 0, y: 80, width: 180, height: 700, zIndex: 5, hasAdMarker: false }];
  assert.equal(detectSideGutters(nonAdSidebar, 1440, 900).length, 0);

  const singleAdGutter = [{ x: 0, y: 80, width: 160, height: 600, zIndex: 5, hasAdMarker: true }];
  assert.equal(detectSideGutters(singleAdGutter, 1440, 900).length, 1);
});

test('isCompactHeaderNav excludes compact top bars without ad markers', () => {
  assert.equal(
    isCompactHeaderNav({ x: 0, y: 0, width: 1440, height: 64 }, { width: 1440, height: 900 }, false),
    true,
  );
  assert.equal(
    isCompactHeaderNav({ x: 0, y: 0, width: 1440, height: 96 }, { width: 1440, height: 900 }, false),
    false,
  );
  assert.equal(
    isCompactHeaderNav({ x: 0, y: 0, width: 1440, height: 64 }, { width: 1440, height: 900 }, true),
    false,
  );
  assert.equal(
    isCompactHeaderNav({ x: 0, y: 0, width: 390, height: 56 }, { width: 390, height: 844 }, false),
    true,
  );
  assert.equal(
    isCompactHeaderNav({ x: 0, y: 0, width: 390, height: 72 }, { width: 390, height: 844 }, false),
    false,
  );
});

// ---------------------------------------------------------------------------
// Detector tests
// ---------------------------------------------------------------------------

test('classifyHost uses DNS suffix matching for AD_DOMAINS and TRACKER_DOMAINS', () => {
  assert.equal(classifyHost('ads.doubleclick.net'), 'ad');
  assert.equal(classifyHost('https://reklam.hurriyet.com.tr/banner.js'), 'ad');
  assert.equal(classifyHost('www.google-analytics.com'), 'tracker');
  assert.equal(classifyHost('gemius.com.tr'), 'tracker');
  assert.equal(classifyHost('notdoubleclick.net'), null);
  assert.equal(classifyHost('example.com'), null);
});

test('classifyConsentButtonText obeys Turkish folding, reject-first order, and disagree exclusion', () => {
  assert.equal(classifyConsentButtonText('İSTEĞE BAĞLILARI REDDET'), 'reject');
  assert.equal(classifyConsentButtonText('Çerezleri Reddet'), 'reject');
  assert.equal(classifyConsentButtonText('KABUL ETMİYORUM'), 'reject');
  assert.equal(classifyConsentButtonText('Tümünü Reddet'), 'reject');
  assert.equal(classifyConsentButtonText('Do not accept'), 'reject');
  assert.equal(classifyConsentButtonText('Only necessary'), 'reject');

  assert.equal(classifyConsentButtonText('Kabul Et'), 'accept');
  assert.equal(classifyConsentButtonText('Tümüne İzin Ver'), 'accept');
  assert.equal(classifyConsentButtonText('I AGREE'), 'accept');
  assert.equal(classifyConsentButtonText('Accept all'), 'accept');

  assert.equal(classifyConsentButtonText('Disagree'), null);
  assert.equal(classifyConsentButtonText('I disagree'), null);
  assert.equal(classifyConsentButtonText('Ücretsiz'), null);
  assert.equal(classifyConsentButtonText('Ziyaret et'), null);
});

test('isCookieBannerText recognizes TR and EN consent copy', () => {
  assert.equal(isCookieBannerText('Sitemizde çerezler ve KVKK kapsamında veri işlenmektedir.'), true);
  assert.equal(isCookieBannerText('We use cookies to improve your experience.'), true);
  assert.equal(isCookieBannerText('Breaking news: local weather forecast for tomorrow.'), false);
});

test('detectWafChallenge detects Cloudflare/WAF challenges and ignores normal 200 articles', () => {
  const cfReason = detectWafChallenge({
    status: 403,
    title: 'Just a moment...',
    bodySnippet: '<div class="cf-challenge">Checking your browser</div>',
    hasChallengeDom: true,
  });
  assert.ok(typeof cfReason === 'string' && cfReason.length > 0);

  const rateLimitReason = detectWafChallenge({
    status: 429,
    title: 'Too Many Requests',
    bodySnippet: 'Rate limit exceeded',
    hasChallengeDom: false,
  });
  assert.ok(typeof rateLimitReason === 'string' && rateLimitReason.length > 0);

  const domReason = detectWafChallenge({
    status: 200,
    title: 'Loading',
    bodySnippet: '',
    hasChallengeDom: true,
  });
  assert.ok(typeof domReason === 'string' && domReason.length > 0);

  assert.equal(
    detectWafChallenge({
      status: 200,
      title: 'The climate challenge of our decade',
      bodySnippet:
        'This long-form article explores the challenge of decarbonizing industry and mentions recaptcha in passing.',
      hasChallengeDom: false,
    }),
    null,
  );
});

test('detectPaywallOrLoginWall distinguishes paywall, login_wall, and normal pages', () => {
  assert.equal(
    detectPaywallOrLoginWall({
      jsonLdAccessible: false,
      overlayCoverage: 0,
      visibleWordCount: 500,
      hasPaywallMarkers: false,
      hasLoginForm: false,
    }),
    'paywall',
  );

  assert.equal(
    detectPaywallOrLoginWall({
      jsonLdAccessible: null,
      overlayCoverage: 0.4,
      visibleWordCount: 300,
      hasPaywallMarkers: true,
      hasLoginForm: false,
    }),
    'paywall',
  );

  assert.equal(
    detectPaywallOrLoginWall({
      jsonLdAccessible: null,
      overlayCoverage: 0.65,
      visibleWordCount: 45,
      hasPaywallMarkers: false,
      hasLoginForm: true,
    }),
    'login_wall',
  );

  assert.equal(
    detectPaywallOrLoginWall({
      jsonLdAccessible: null,
      overlayCoverage: 0.1,
      visibleWordCount: 750,
      hasPaywallMarkers: false,
      hasLoginForm: true,
    }),
    null,
  );

  assert.equal(
    detectPaywallOrLoginWall({
      jsonLdAccessible: true,
      overlayCoverage: 0,
      visibleWordCount: 1200,
      hasPaywallMarkers: false,
      hasLoginForm: false,
    }),
    null,
  );
});

test('classifyCookieBanner scores compliant Reject banners 0..2 and dark patterns 12', () => {
  const compliantSmall = classifyCookieBanner({
    text: 'Çerez tercihleri: Reddet / Kabul Et',
    areaRatio: 0.04,
    hasRejectButton: true,
    rejectProminenceOk: true,
    hasCloseButton: true,
    blocksScroll: false,
  });
  assert.equal(compliantSmall.isDarkPattern, false);
  assert.equal(compliantSmall.penalty, 0);

  const compliantMedium = classifyCookieBanner({
    text: 'Cookie notice: Reject / Accept',
    areaRatio: 0.1,
    hasRejectButton: true,
    rejectProminenceOk: true,
    hasCloseButton: false,
    blocksScroll: false,
  });
  assert.equal(compliantMedium.isDarkPattern, false);
  assert.equal(compliantMedium.penalty, 1);

  const compliantLarger = classifyCookieBanner({
    text: 'Cookie notice: Reject / Accept',
    areaRatio: 0.18,
    hasRejectButton: true,
    rejectProminenceOk: true,
    hasCloseButton: true,
    blocksScroll: false,
  });
  assert.equal(compliantLarger.isDarkPattern, false);
  assert.equal(compliantLarger.penalty, 2);

  const missingReject = classifyCookieBanner({
    text: 'Bu site çerez kullanır.',
    areaRatio: 0.08,
    hasRejectButton: false,
    rejectProminenceOk: false,
    hasCloseButton: false,
    blocksScroll: false,
  });
  assert.equal(missingReject.isDarkPattern, true);
  assert.equal(missingReject.penalty, 12);

  const scrollBlocked = classifyCookieBanner({
    text: 'Cookie settings: Reject / Accept',
    areaRatio: 0.15,
    hasRejectButton: true,
    rejectProminenceOk: true,
    hasCloseButton: false,
    blocksScroll: true,
  });
  assert.equal(scrollBlocked.isDarkPattern, true);
  assert.equal(scrollBlocked.penalty, 12);

  const asymmetric = classifyCookieBanner({
    text: 'Cookie settings: Reject / Accept',
    areaRatio: 0.08,
    hasRejectButton: true,
    rejectProminenceOk: false,
    hasCloseButton: true,
    blocksScroll: false,
  });
  assert.equal(asymmetric.isDarkPattern, true);
  assert.equal(asymmetric.penalty, 12);

  const infoCompact = classifyCookieBanner({
    text: 'Bu site yalnızca zorunlu depolama kullanır.',
    areaRatio: 0.046,
    hasRejectButton: false,
    rejectProminenceOk: false,
    hasCloseButton: true,
    blocksScroll: false,
    isZeroTrackingSite: true,
  });
  assert.equal(infoCompact.isDarkPattern, false);
  assert.equal(infoCompact.penalty, 0);
  assert.equal(infoCompact.reason, 'informational_compact');

  const infoSmall = classifyCookieBanner({
    text: 'Bu site yalnızca zorunlu depolama kullanır.',
    areaRatio: 0.083,
    hasRejectButton: false,
    rejectProminenceOk: false,
    hasCloseButton: true,
    blocksScroll: false,
    isZeroTrackingSite: true,
  });
  assert.equal(infoSmall.isDarkPattern, false);
  assert.equal(infoSmall.penalty, 1);
  assert.equal(infoSmall.reason, 'informational_small');

  const infoNoClose = classifyCookieBanner({
    text: 'Bu site yalnızca zorunlu depolama kullanır.',
    areaRatio: 0.046,
    hasRejectButton: false,
    rejectProminenceOk: false,
    hasCloseButton: false,
    blocksScroll: false,
    isZeroTrackingSite: true,
  });
  assert.equal(infoNoClose.isDarkPattern, true);
  assert.equal(infoNoClose.penalty, 12);

  const trackingWithClose = classifyCookieBanner({
    text: 'Bu site reklam çerezi kullanır.',
    areaRatio: 0.046,
    hasRejectButton: false,
    rejectProminenceOk: false,
    hasCloseButton: true,
    blocksScroll: false,
    isZeroTrackingSite: false,
  });
  assert.equal(trackingWithClose.isDarkPattern, true);
  assert.equal(trackingWithClose.penalty, 12);
});

// ---------------------------------------------------------------------------
// OG Card tests
// ---------------------------------------------------------------------------

test('renderOgCardHtml escapes dynamic strings and renders language-neutral darkroom card', () => {
  const xss = '<script>alert(1)</script>"\'&';
  const html = renderOgCardHtml({
    domain: xss,
    displayName: `Site ${xss}`,
    overallScore: 87.4,
    grade: 'A',
    categories: { ads: 92, security: 88, perf: 79, layout: 90 },
    status: 'active',
    scannedAt: '2026-12-22T11:50:00Z',
    scanRegion: 'FRA / DE',
    scoringVersion: '1.0.0',
  });

  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes(escapeHtml(xss)), true);
  assert.equal(html.includes('ADS'), true);
  assert.equal(html.includes('SEC'), true);
  assert.equal(html.includes('SPD'), true);
  assert.equal(html.includes('UX'), true);
  assert.equal(html.includes('2026-12-22'), true);
  assert.equal(html.includes('#101113'), true);
  assert.equal(html.includes('#16171a'), true);
  assert.equal(html.includes('#f4f4f2'), true);
  assert.equal(html.includes('#f0a35e'), true);
  assert.equal(html.includes('1200px'), true);
  assert.equal(html.includes('630px'), true);
  // Ensure no Turkish/English prose sentences sneak in
  assert.equal(html.includes('Overall score'), false);
  assert.equal(html.includes('Genel puan'), false);
});

test('renderOgCardHtml renders neutral N/A state safely for unmeasured sites', () => {
  const html = renderOgCardHtml({
    domain: 'example.com',
    displayName: 'Example',
    overallScore: null,
    grade: null,
    categories: null,
    status: 'blocked_waf',
    scannedAt: '2026-12-22T12:00:00Z',
    scanRegion: 'IST / TR',
  });
  assert.equal(html.includes('N/A'), true);
  assert.equal(html.includes('WAF'), true);
  assert.equal(html.includes('2026-12-22'), true);
});

// ---------------------------------------------------------------------------
// Probe script & annotations tests
// ---------------------------------------------------------------------------

test('buildProbeScript produces valid standalone JS with no esbuild __name helpers', () => {
  const script = buildProbeScript({
    viewport: 'desktop',
    viewportWidth: 1440,
    viewportHeight: 900,
    pageHost: 'example.com',
  });
  assert.equal(script.includes('__name('), false);
  assert.equal(script.includes('disagree'), true);
  assert.equal(script.includes("toLocaleLowerCase('tr-TR')"), true);
  assert.doesNotThrow(() => {
    // Syntax check only — never executes DOM code in Node
    new Function(`return (${script});`);
  });
});

test('buildAnnotationsFromProbe clips to viewport, deduplicates overlaps, and uses i18n label keys', () => {
  const annotations = buildAnnotationsFromProbe(
    {
      sideGutters: [{ x: -20, y: 100, width: 180, height: 600 }],
      adRects: [
        { x: 0, y: 100, width: 160, height: 600 }, // exact duplicate of clipped side gutter
        { x: 400, y: 800, width: 728, height: 150 },
      ],
      stickyBannerRects: [{ x: 0, y: 820, width: 1440, height: 80 }],
      interstitialRects: [],
      cookieRects: [{ x: 20, y: 780, width: 320, height: 100 }],
      autoplayRects: [{ x: 500, y: 200, width: 300, height: 200 }],
    },
    { width: 1440, height: 900 },
  );

  const adBoxes = annotations.filter((a) => a.kind === 'ad');
  assert.equal(adBoxes.length, 2);
  assert.deepEqual(adBoxes[0], {
    x: 0,
    y: 100,
    w: 160,
    h: 600,
    kind: 'ad',
    label_key: 'report.annotations.ad',
    detail: 'side_gutter',
  });
  assert.deepEqual(adBoxes[1], {
    x: 400,
    y: 800,
    w: 728,
    h: 100,
    kind: 'ad',
    label_key: 'report.annotations.ad',
  });
  assert.equal(annotations.find((a) => a.kind === 'cookie')?.label_key, 'report.annotations.cookie');
  assert.equal(annotations.find((a) => a.kind === 'sticky')?.label_key, 'report.annotations.sticky');
  assert.equal(
    annotations.find((a) => a.kind === 'autoplay')?.label_key,
    'report.annotations.autoplay',
  );
});

// ---------------------------------------------------------------------------
// Engine HTTP probe tests
// ---------------------------------------------------------------------------

test('parseSecurityHeaders detects all 6 headers and CSP frame-ancestors fallback', () => {
  const full = new Headers({
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=()',
  });
  assert.deepEqual(parseSecurityHeaders(full), {
    hsts: true,
    csp: true,
    xContentTypeOptions: true,
    xFrameOptions: true,
    referrerPolicy: true,
    permissionsPolicy: true,
  });

  const commaJoined = new Headers({
    'Content-Security-Policy': "default-src 'self', frame-ancestors 'none'",
  });
  assert.equal(parseSecurityHeaders(commaJoined).xFrameOptions, true);

  const minimal = new Headers({
    'X-Content-Type-Options': 'invalid',
  });
  assert.deepEqual(parseSecurityHeaders(minimal), {
    hsts: false,
    csp: false,
    xContentTypeOptions: false,
    xFrameOptions: false,
    referrerPolicy: false,
    permissionsPolicy: false,
  });
});

test('extractColoFromCfRay parses edge colo code', () => {
  assert.equal(extractColoFromCfRay('8f1234567890abcd-FRA'), 'FRA');
  assert.equal(extractColoFromCfRay('999-ist'), 'IST');
  assert.equal(extractColoFromCfRay(null), null);
  assert.equal(extractColoFromCfRay('malformed'), null);
});

test('probeHttp checks HTTPS redirect, headers, robots.txt opt-out, and SSRF guard', async () => {
  await assert.rejects(() => probeHttp('http://127.0.0.1/'), SsrfBlockedError);

  const okFetch = async (input) => {
    const url = String(input);
    if (url === 'https://example.com/robots.txt') {
      return new Response('User-agent: *\nDisallow: /private\n', { status: 200 });
    }
    if (url === 'http://example.com/') {
      return new Response('', {
        status: 301,
        headers: { Location: 'https://example.com/' },
      });
    }
    return new Response('<html><head><title>Example</title></head><body>Hello</body></html>', {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cf-ray': 'abc123-FRA',
        'strict-transport-security': 'max-age=31536000',
        'content-security-policy': "default-src 'self'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'permissions-policy': 'camera=()',
      },
    });
  };

  const okProbe = await probeHttp('https://example.com/', okFetch);
  assert.equal(okProbe.httpStatus, 200);
  assert.equal(okProbe.isHttps, true);
  assert.equal(okProbe.redirectsHttpToHttps, true);
  assert.equal(okProbe.robotsBlocked, false);
  assert.equal(okProbe.wafReason, null);
  assert.equal(okProbe.cfRayColo, 'FRA');
  assert.equal(okProbe.headers.hsts, true);

  const optedOutFetch = async (input) => {
    const url = String(input);
    if (url === 'https://optout.example/robots.txt') {
      return new Response('User-agent: OzanScoreBot\nDisallow: /\n', { status: 200 });
    }
    throw new Error(`Unexpected fetch after robots opt-out: ${url}`);
  };
  const optedOutProbe = await probeHttp('https://optout.example/', optedOutFetch);
  assert.equal(optedOutProbe.robotsBlocked, true);
  assert.equal(optedOutProbe.httpStatus, 0);

  const wafFetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/robots.txt')) {
      return new Response('', { status: 404 });
    }
    if (url.startsWith('http://')) {
      return new Response('', { status: 301, headers: { Location: 'https://waf.example/' } });
    }
    return new Response('<html><head><title>Just a moment...</title></head><div class="cf-challenge"></div></html>', {
      status: 403,
      headers: { 'content-type': 'text/html', 'cf-ray': 'def456-IST' },
    });
  };
  const wafProbe = await probeHttp('https://waf.example/', wafFetch);
  assert.equal(wafProbe.httpStatus, 403);
  assert.equal(wafProbe.cfRayColo, 'IST');
  assert.ok(typeof wafProbe.wafReason === 'string' && wafProbe.wafReason.length > 0);
});

test('probeHttp rethrows SsrfBlockedError from robots.txt and HTTP upgrade redirects and caps robots read', async () => {
  const robotsSsrfFetch = async (input) => {
    const url = String(input);
    if (url === 'https://evil-robots.example/robots.txt') {
      return new Response('', {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await assert.rejects(() => probeHttp('https://evil-robots.example/', robotsSsrfFetch), SsrfBlockedError);

  const upgradeSsrfFetch = async (input) => {
    const url = String(input);
    if (url === 'https://evil-upgrade.example/robots.txt') {
      return new Response('', { status: 404 });
    }
    if (url === 'https://evil-upgrade.example/') {
      return new Response('<html><title>OK</title></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'http://evil-upgrade.example/') {
      return new Response('', {
        status: 301,
        headers: { Location: 'http://127.0.0.1/secret' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await assert.rejects(
    () => probeHttp('https://evil-upgrade.example/', upgradeSsrfFetch),
    SsrfBlockedError,
  );

  // Oversized robots.txt (> 64 KB) is bounded; Disallow past 64 KB does not break parsing or read unbounded bytes.
  let cancelled = false;
  const largeRobotsFetch = async (input) => {
    const url = String(input);
    if (url === 'https://big-robots.example/robots.txt') {
      const encoder = new TextEncoder();
      const chunk = encoder.encode(`# ${'a'.repeat(8190)}\n`);
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= 20) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (url === 'http://big-robots.example/') {
      return new Response('', { status: 301, headers: { Location: 'https://big-robots.example/' } });
    }
    return new Response('<html><title>OK</title></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  const bigProbe = await probeHttp('https://big-robots.example/', largeRobotsFetch);
  assert.equal(bigProbe.robotsBlocked, false);
  assert.equal(cancelled, true);
});

test('probe-script excludes CMP backdrop, isolates tall DISMISS cookie wall, and treats sticky aside nav as nav', async () => {
  function makeEl(tag, opts = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      className: opts.className ?? '',
      innerText: opts.innerText ?? '',
      textContent: opts.textContent ?? '',
      value: opts.value ?? '',
      attrs: opts.attrs ?? {},
      style: {
        position: 'static',
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        zIndex: '0',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        color: 'rgb(20, 20, 20)',
        fontSize: '16px',
        overflow: 'visible',
        overflowY: 'visible',
        ...(opts.style ?? {}),
      },
      rect: opts.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      children: [],
      parentElement: null,
      shadowRoot: null,
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      },
      getBoundingClientRect() {
        return this.rect;
      },
      contains(other) {
        if (other === this) return true;
        return this.children.some((child) => child.contains(other));
      },
      closest() {
        return null;
      },
      append(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const out = [];
        const matchOne = (node, s) => {
          const part = s.trim();
          if (part === '#onetrust-banner-sdk') return node.id === 'onetrust-banner-sdk';
          if (part === 'nav') return node.tagName === 'NAV';
          if (part === '[role="navigation"]') return node.getAttribute('role') === 'navigation';
          if (part === 'button') return node.tagName === 'BUTTON';
          if (part === 'a') return node.tagName === 'A';
          if (part === '[role="button"]') return node.getAttribute('role') === 'button';
          if (part === 'input[type="button"]') return node.tagName === 'INPUT' && node.getAttribute('type') === 'button';
          if (part === 'input[type="submit"]') return node.tagName === 'INPUT' && node.getAttribute('type') === 'submit';
          if (part === '[data-ad-slot]') return node.hasAttribute('data-ad-slot');
          return false;
        };
        const selectors = sel.split(',');
        const visit = (node) => {
          for (const child of node.children) {
            if (selectors.some((s) => matchOne(child, s))) {
              out.push(child);
            }
            visit(child);
          }
        };
        visit(this);
        return out;
      },
    };
    return el;
  }

  const runProbe = async (elements, viewport = { width: 1440, height: 900 }) => {
    const html = makeEl('html', { attrs: { lang: 'en' } });
    const body = makeEl('body', { innerText: 'Documentation content '.repeat(50) });
    html.append(body);
    for (const el of elements) body.append(el);
    const all = [];
    const collect = (node) => {
      all.push(node);
      for (const c of node.children) collect(c);
    };
    collect(html);

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevGetComputedStyle = globalThis.getComputedStyle;
    const prevLocation = globalThis.location;

    globalThis.window = { innerWidth: viewport.width, innerHeight: viewport.height };
    globalThis.location = { href: 'https://docs.example/', protocol: 'https:' };
    globalThis.getComputedStyle = (el) => el.style;
    globalThis.document = {
      title: 'Docs',
      documentElement: html,
      body,
      getElementsByTagName: (tag) => (tag === '*' ? all : []),
      querySelector: (sel) => html.querySelector(sel),
      querySelectorAll: (sel) => html.querySelectorAll(sel),
    };

    try {
      const script = buildProbeScript({
        viewport: 'desktop',
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        pageHost: 'docs.example',
      });
      return await new Function(`return (${script});`)();
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.getComputedStyle = prevGetComputedStyle;
      globalThis.location = prevLocation;
    }
  };

  // Case 1: Full-screen backdrop wrapping #onetrust-banner-sdk + sticky <aside><nav> sidebars + ad <aside><nav>
  const backdrop = makeEl('div', {
    className: 'cmp-backdrop',
    style: { position: 'fixed', zIndex: '999', backgroundColor: 'rgba(0, 0, 0, 0.5)' },
    rect: { left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900 },
  });
  const onetrust = makeEl('div', {
    id: 'onetrust-banner-sdk',
    innerText: 'We use cookies',
    style: { position: 'fixed', zIndex: '1000' },
    rect: { left: 0, top: 800, right: 1440, bottom: 900, width: 1440, height: 100 },
  });
  onetrust.append(
    makeEl('button', {
      innerText: 'Reject all',
      rect: { left: 100, top: 830, right: 200, bottom: 870, width: 100, height: 40 },
    }),
  );
  backdrop.append(onetrust);

  const leftAside = makeEl('aside', {
    style: { position: 'sticky' },
    rect: { left: 0, top: 80, right: 220, bottom: 820, width: 220, height: 740 },
  });
  leftAside.append(makeEl('nav'));
  const rightAside = makeEl('aside', {
    attrs: { role: 'complementary' },
    style: { position: 'sticky' },
    rect: { left: 1220, top: 80, right: 1440, bottom: 820, width: 220, height: 740 },
  });
  rightAside.append(makeEl('div', { attrs: { role: 'navigation' } }));

  const adAside = makeEl('aside', {
    className: 'reklam-sidebar',
    style: { position: 'fixed' },
    rect: { left: 1280, top: 100, right: 1440, bottom: 700, width: 160, height: 600 },
  });
  adAside.append(makeEl('nav'));

  const res1 = await runProbe([backdrop, leftAside, rightAside, adAside]);
  assert.equal(res1.cookieBanner.present, true);
  assert.equal(res1.interstitialRects.length, 0);
  const gutters = detectSideGutters(res1.fixedCandidates, 1440, 900);
  assert.equal(gutters.length, 1);
  assert.equal(gutters[0].hasAdMarker, true);
  assert.equal(gutters[0].x, 1280);

  // Case 2: Tall custom cookie wall (> 65% height) with uppercase 'DISMISS' button
  const tallWall = makeEl('div', {
    className: 'privacy-wall',
    innerText: 'Your privacy choices: we use cookies for analytics and personalization.',
    style: { position: 'fixed', zIndex: '900', backgroundColor: 'rgba(255, 255, 255, 0.98)' },
    rect: { left: 100, top: 50, right: 1340, bottom: 850, width: 1240, height: 800 },
  });
  tallWall.append(
    makeEl('button', {
      innerText: 'DISMISS',
      rect: { left: 600, top: 760, right: 740, bottom: 800, width: 140, height: 40 },
    }),
  );
  const res2 = await runProbe([tallWall]);
  assert.equal(res2.cookieBanner.present, true);
  assert.equal(res2.interstitialRects.length, 0);
  assert.equal(res2.cookieBanner.hasRejectButton, false);

  // Case 3: Full-viewport fixed app shell with > 2500 chars mentioning çerez/cookie + OK button
  // must NOT become a CMP root and must NOT suppress an ad slot inside it.
  const appShell = makeEl('div', {
    id: 'app',
    innerText: `Bu sayfa çerez ve cookie politikası hakkında bir bölüm içerir. ${'Uygulama içeriği '.repeat(180)}`,
    style: { position: 'fixed', zIndex: '1' },
    rect: { left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900 },
  });
  appShell.append(
    makeEl('button', {
      innerText: 'OK',
      rect: { left: 20, top: 20, right: 80, bottom: 52, width: 60, height: 32 },
    }),
  );
  appShell.append(
    makeEl('div', {
      attrs: { 'data-ad-slot': '123456' },
      style: { position: 'fixed', zIndex: '10' },
      rect: { left: 300, top: 750, right: 1028, bottom: 840, width: 728, height: 90 },
    }),
  );
  const res3 = await runProbe([appShell]);
  assert.equal(res3.cookieBanner.present, false);
  assert.equal(res3.adIframeCount, 1);
  assert.ok(res3.adRects.some((r) => r.width === 728 && r.height === 90));
});

test('handleGuardedRoute validates and follows redirect hops, caps hops, records main-frame metadata, and flags main-frame SSRF', async () => {
  const makeMockRoute = (url, opts = {}) => {
    const events = [];
    const fetchCalls = [];
    let fetchIndex = 0;
    const req = {
      url: () => url,
      resourceType: () => opts.resourceType ?? 'document',
      isNavigationRequest: () => opts.isNavigationRequest ?? true,
      redirectedFrom: () => opts.redirectedFrom ?? null,
      ...(opts.method ? { method: () => opts.method } : {}),
      ...(opts.reqHeaders ? { headers: () => opts.reqHeaders } : {}),
    };
    const route = {
      request: () => req,
      continue: async () => {
        events.push('continue');
      },
      abort: async (code) => {
        events.push(`abort:${code}`);
      },
      fetch: async (fetchOpts) => {
        fetchCalls.push(fetchOpts);
        const hopUrl = fetchOpts?.url ?? url;
        events.push(
          fetchOpts?.url
            ? `fetch:url=${hopUrl}:maxRedirects=${fetchOpts?.maxRedirects}`
            : `fetch:maxRedirects=${fetchOpts?.maxRedirects}`,
        );
        if (opts.fetchError) throw opts.fetchError;
        const step = Array.isArray(opts.responses)
          ? opts.responses[fetchIndex]
          : opts.responses
            ? opts.responses[hopUrl]
            : {
                status: opts.status ?? 200,
                headers: opts.headers ?? { 'content-type': 'text/html' },
              };
        fetchIndex += 1;
        if (!step) {
          throw new Error(`Unexpected fetch for ${hopUrl}`);
        }
        const statusCode = step.status ?? 200;
        return {
          status: () => statusCode,
          headers: () => step.headers ?? { 'content-type': 'text/html' },
          dispose: async () => {
            events.push(`dispose:${statusCode}`);
          },
        };
      },
      fulfill: async ({ response }) => {
        events.push(`fulfill:${response.status()}`);
      },
    };
    return { route, events, fetchCalls };
  };

  // Inline data: URL continues without fetch
  const inlineState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const dataMock = makeMockRoute('data:text/plain,hi');
  await handleGuardedRoute(dataMock.route, inlineState);
  assert.deepEqual(dataMock.events, ['continue']);

  // file:// scheme aborted and flagged on main frame
  const fileState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const fileMock = makeMockRoute('file:///etc/passwd');
  await handleGuardedRoute(fileMock.route, fileState);
  assert.deepEqual(fileMock.events, ['abort:blockedbyclient']);
  assert.ok(fileState.mainFrameSsrfError instanceof SsrfBlockedError);

  // Main-frame 302 to metadata IP aborted and disposed, mainFrameSsrfError recorded
  const ssrfState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const ssrfMock = makeMockRoute('https://public.example/', {
    status: 302,
    headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
  });
  await handleGuardedRoute(ssrfMock.route, ssrfState);
  assert.deepEqual(ssrfMock.events, ['fetch:maxRedirects=0', 'abort:blockedbyclient', 'dispose:302']);
  assert.ok(ssrfState.mainFrameSsrfError instanceof SsrfBlockedError);

  // Public non-document subresource fast-paths via continue() after assertSafePublicUrl
  // to avoid Worker CPU exhaustion (Error 1102) on heavy news portals.
  const subState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const subPublicMock = makeMockRoute('https://cdn.example/a.js', {
    resourceType: 'script',
    isNavigationRequest: false,
  });
  await handleGuardedRoute(subPublicMock.route, subState);
  assert.deepEqual(subPublicMock.events, ['continue']);
  assert.equal(subState.mainFrameSsrfError, null);

  // Direct subresource SSRF aborted WITHOUT setting mainFrameSsrfError
  const subDirectMock = makeMockRoute('http://127.0.0.1/evil.js', {
    resourceType: 'script',
    isNavigationRequest: false,
  });
  await handleGuardedRoute(subDirectMock.route, subState);
  assert.deepEqual(subDirectMock.events, ['abort:blockedbyclient']);
  assert.equal(subState.mainFrameSsrfError, null);

  // Non-main-frame document (iframe) 302 to loopback aborted & disposed WITHOUT setting mainFrameSsrfError
  const iframeState = {
    maxRedirects: 5,
    hopCounts: new Map(),
    mainFrameSsrfError: null,
    isMainFrameRequest: () => false,
  };
  const iframeMock = makeMockRoute('https://embed.example/frame', {
    resourceType: 'document',
    isNavigationRequest: true,
    status: 302,
    headers: { location: 'http://127.0.0.1/evil' },
  });
  await handleGuardedRoute(iframeMock.route, iframeState);
  assert.deepEqual(iframeMock.events, ['fetch:maxRedirects=0', 'abort:blockedbyclient', 'dispose:302']);
  assert.equal(iframeState.mainFrameSsrfError, null);

  // Valid 301 -> 301 (relative Location) -> 200 follows Location, disposes intermediates,
  // records final URL/status/headers, and fulfills ONLY the 200 response.
  const okState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const finalHeaders = {
    'content-type': 'text/html; charset=utf-8',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
  };
  const okMock = makeMockRoute('https://gov.example/', {
    responses: [
      { status: 301, headers: { location: 'https://www.gov.example/', 'set-cookie': 'a=1' } },
      { status: 301, headers: { location: '/home' } },
      { status: 200, headers: finalHeaders },
    ],
  });
  await handleGuardedRoute(okMock.route, okState);
  assert.deepEqual(okMock.events, [
    'fetch:maxRedirects=0',
    'dispose:301',
    'fetch:url=https://www.gov.example/:maxRedirects=0',
    'dispose:301',
    'fetch:url=https://www.gov.example/home:maxRedirects=0',
    'fulfill:200',
    'dispose:200',
  ]);
  assert.equal(okState.mainFrameFinalUrl, 'https://www.gov.example/home');
  assert.equal(okState.mainFrameStatus, 200);
  assert.deepEqual(okState.mainFrameHeaders, finalHeaders);
  assert.equal(okState.hopCounts.get('document:https://www.gov.example/'), 1);
  assert.equal(okState.hopCounts.get('document:https://www.gov.example/home'), 2);
  assert.equal(okState.mainFrameSsrfError, null);

  // Subresource redirect does NOT overwrite main-frame metadata
  const subRedirectMock = makeMockRoute('https://cdn.example/old.js', {
    resourceType: 'script',
    isNavigationRequest: false,
    responses: [
      { status: 301, headers: { location: 'https://cdn.example/new.js' } },
      { status: 200, headers: { 'content-type': 'application/javascript' } },
    ],
  });
  await handleGuardedRoute(subRedirectMock.route, okState);
  assert.equal(okState.mainFrameFinalUrl, 'https://www.gov.example/home');
  assert.equal(okState.mainFrameStatus, 200);
  assert.deepEqual(okState.mainFrameHeaders, finalHeaders);

  // Non-redirect first hop still captures main-frame headers/status/URL
  const directState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const directMock = makeMockRoute('https://direct.example/', {
    status: 200,
    headers: { 'strict-transport-security': 'max-age=63072000', 'x-content-type-options': 'nosniff' },
  });
  await handleGuardedRoute(directMock.route, directState);
  assert.equal(directState.mainFrameFinalUrl, 'https://direct.example/');
  assert.equal(directState.mainFrameStatus, 200);
  assert.deepEqual(directState.mainFrameHeaders, {
    'strict-transport-security': 'max-age=63072000',
    'x-content-type-options': 'nosniff',
  });

  // Cross-origin 301 POST switches to GET and strips host, cookie, authorization, and body headers
  const postState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const postMock = makeMockRoute('https://origin-a.example/submit', {
    method: 'POST',
    reqHeaders: {
      host: 'origin-a.example',
      cookie: 'session=abc',
      authorization: 'Bearer secret',
      'content-type': 'application/json',
      'content-length': '12',
      'user-agent': 'TestUA',
    },
    responses: [
      { status: 301, headers: { location: 'https://origin-b.example/result' } },
      { status: 200, headers: { 'content-type': 'text/html' } },
    ],
  });
  await handleGuardedRoute(postMock.route, postState);
  assert.equal(postMock.fetchCalls[1].method, 'GET');
  assert.deepEqual(postMock.fetchCalls[1].headers, { 'user-agent': 'TestUA' });

  // Seeded redirect count at maxRedirects (5) aborts with SsrfBlockedError
  okState.hopCounts.set('document:https://loop.example/', 5);
  const loopMock = makeMockRoute('https://loop.example/', {
    status: 302,
    headers: { location: 'https://loop2.example/' },
  });
  await handleGuardedRoute(loopMock.route, okState);
  assert.deepEqual(loopMock.events, ['fetch:maxRedirects=0', 'abort:blockedbyclient', 'dispose:302']);
  assert.ok(okState.mainFrameSsrfError instanceof SsrfBlockedError);

  // Real 6-hop chain exceeding maxRedirects (5) aborts with SsrfBlockedError
  const chainState = { maxRedirects: 5, hopCounts: new Map(), mainFrameSsrfError: null };
  const chainMock = makeMockRoute('https://hop0.example/', {
    responses: [
      { status: 302, headers: { location: 'https://hop1.example/' } },
      { status: 302, headers: { location: 'https://hop2.example/' } },
      { status: 302, headers: { location: 'https://hop3.example/' } },
      { status: 302, headers: { location: 'https://hop4.example/' } },
      { status: 302, headers: { location: 'https://hop5.example/' } },
      { status: 302, headers: { location: 'https://hop6.example/' } },
    ],
  });
  await handleGuardedRoute(chainMock.route, chainState);
  assert.equal(chainMock.fetchCalls.length, 6);
  assert.ok(chainMock.events.includes('abort:blockedbyclient'));
  assert.equal(chainMock.events.some((e) => e.startsWith('fulfill:')), false);
  assert.ok(chainState.mainFrameSsrfError instanceof SsrfBlockedError);
});

test('resolveEffectiveSecurityHeaders prioritizes non-empty routeHeaders, then mainHeaders, then probeHeaders', () => {
  const probeHeaders = {
    hsts: true,
    csp: true,
    xContentTypeOptions: true,
    xFrameOptions: true,
    referrerPolicy: true,
    permissionsPolicy: true,
  };

  assert.deepEqual(
    resolveEffectiveSecurityHeaders(
      { 'Strict-Transport-Security': 'max-age=31536000', 'X-Content-Type-Options': 'nosniff' },
      { 'Content-Security-Policy': "default-src 'self'" },
      probeHeaders,
    ),
    {
      hsts: true,
      csp: false,
      xContentTypeOptions: true,
      xFrameOptions: false,
      referrerPolicy: false,
      permissionsPolicy: false,
    },
  );

  assert.deepEqual(
    resolveEffectiveSecurityHeaders(
      {},
      { 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'" },
      probeHeaders,
    ),
    {
      hsts: false,
      csp: true,
      xContentTypeOptions: false,
      xFrameOptions: true,
      referrerPolicy: false,
      permissionsPolicy: false,
    },
  );

  assert.deepEqual(resolveEffectiveSecurityHeaders(null, {}, probeHeaders), probeHeaders);
  assert.deepEqual(resolveEffectiveSecurityHeaders({}, null, probeHeaders), probeHeaders);
  assert.deepEqual(resolveEffectiveSecurityHeaders(undefined, undefined, probeHeaders), probeHeaders);
});

test('classifyObservedRequests evaluates mixed content and tracker exclusion against finalUrl', () => {
  const result = classifyObservedRequests(
    [
      { url: 'data:image/png;base64,abc', resourceType: 'image', isNavigationMainFrame: false },
      { url: 'http://old.example/', resourceType: 'document', isNavigationMainFrame: true },
      { url: 'https://final.example/', resourceType: 'document', isNavigationMainFrame: true },
      { url: 'http://cdn.final.example/legacy.jpg', resourceType: 'image', isNavigationMainFrame: false },
      { url: 'https://a.hotjar.com/1.js', resourceType: 'script', isNavigationMainFrame: false },
      { url: 'https://b.hotjar.com/2.js', resourceType: 'script', isNavigationMainFrame: false },
      { url: 'https://ads.doubleclick.net/ad.js', resourceType: 'script', isNavigationMainFrame: false },
    ],
    'https://final.example/',
  );

  assert.equal(result.requestCount, 6);
  assert.equal(result.networkMixedContentCount, 1); // ignores main-frame http://old.example/ hop
  assert.equal(result.networkAdScriptCount, 1);
  assert.deepEqual(result.trackerDomains, ['hotjar.com']); // deduplicates a/b subdomains
});

test('createSingleFlightBrowserGetter shares one launch across concurrent calls and closes late launches', async () => {
  let launches = 0;
  let closed = 0;
  let resolveFirst;

  const manager = createSingleFlightBrowserGetter(
    () =>
      new Promise((resolve, reject) => {
        launches += 1;
        if (launches === 1) {
          resolveFirst = resolve;
        } else if (launches === 2) {
          reject(new Error('transient launch failure'));
        } else {
          resolve({
            isConnected: () => true,
            close: async () => {
              closed += 1;
            },
          });
        }
      }),
  );

  const p1 = manager.get();
  const p2 = manager.get();
  assert.equal(launches, 1);
  resolveFirst({
    isConnected: () => true,
    close: async () => {
      closed += 1;
    },
  });
  const [b1, b2] = await Promise.all([p1, p2]);
  assert.equal(b1, b2);

  await manager.close();
  assert.equal(closed, 1);

  await assert.rejects(() => manager.get(), /transient launch failure/);
  const b3 = await manager.get();
  assert.equal(b3.isConnected(), true);
  assert.equal(launches, 3);
  await manager.close();
  assert.equal(closed, 2);
});

test('regression: buildProbeScript detects Turkish cookie banner containing kişisel veriler', async () => {
  const makeEl = (tag, opts = {}) => {
    const style = {
      position: 'static',
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      zIndex: '0',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      overflowY: 'visible',
      fontSize: '16px',
      color: 'rgb(0, 0, 0)',
      fontWeight: '400',
      borderWidth: '0px',
      paddingTop: '0px',
      paddingBottom: '0px',
      ...(opts.style ?? {}),
    };
    const attrs = { ...(opts.attrs ?? {}) };
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      className: opts.className ?? '',
      innerText: opts.innerText ?? '',
      textContent: opts.innerText ?? '',
      children,
      parentElement: null,
      shadowRoot: null,
      style,
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      hasAttribute: (k) => k in attrs,
      getBoundingClientRect: () =>
        opts.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      contains(other) {
        if (other === el) return true;
        return children.some((child) => child.contains(other));
      },
      closest() {
        return null;
      },
      append(...nodes) {
        for (const n of nodes) {
          n.parentElement = el;
          children.push(n);
        }
      },
      matches(sel) {
        return sel.split(',').some((s) => {
          const t = s.trim();
          if (t.startsWith('#')) return el.id === t.slice(1);
          if (t.startsWith('.')) return el.className.split(/\s+/).includes(t.slice(1));
          return el.tagName.toLowerCase() === t.toLowerCase();
        });
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const out = [];
        const visit = (node) => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            visit(child);
          }
        };
        visit(el);
        return out;
      },
    };
    return el;
  };

  const html = makeEl('html', { attrs: { lang: 'tr' } });
  const body = makeEl('body', { innerText: 'Haber içeriği '.repeat(40) });
  const banner = makeEl('div', {
    className: 'notice-bar',
    innerText: 'Bu sitede kişisel veriler korunmaktadır.',
    style: { position: 'fixed', zIndex: '999', backgroundColor: 'rgba(16, 17, 19, 0.96)' },
    rect: { left: 0, top: 760, right: 1440, bottom: 900, width: 1440, height: 140 },
  });
  banner.append(
    makeEl('button', {
      innerText: 'Reddet',
      rect: { left: 100, top: 820, right: 200, bottom: 860, width: 100, height: 40 },
    }),
  );
  body.append(banner);
  html.append(body);
  const all = [html, body, banner, banner.children[0]];

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevLocation = globalThis.location;

  globalThis.window = { innerWidth: 1440, innerHeight: 900 };
  globalThis.location = { href: 'https://ornek.tr/', protocol: 'https:' };
  globalThis.getComputedStyle = (el) => el.style;
  globalThis.document = {
    title: 'Örnek',
    documentElement: html,
    body,
    getElementsByTagName: (tag) => (tag === '*' ? all : []),
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
  };

  try {
    const script = buildProbeScript({
      viewport: 'desktop',
      viewportWidth: 1440,
      viewportHeight: 900,
      pageHost: 'ornek.tr',
    });
    assert.ok(script.includes('kişisel veriler'));
    const res = await new Function(`return (${script});`)();
    assert.equal(res.cookieBanner.present, true);
    assert.equal(res.cookieBanner.hasRejectButton, true);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.location = prevLocation;
  }
});

