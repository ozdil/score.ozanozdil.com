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
  extractColoFromCfRay,
  parseSecurityHeaders,
  probeHttp,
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
