/**
 * Self-contained DOM probe script builder for Playwright `page.evaluate(script)`.
 *
 * Emits a plain JavaScript IIFE expression string with ZERO outer closures and
 * ZERO TypeScript/esbuild `__name(...)` helpers so evaluation inside Chromium
 * never breaks after bundling. Also provides pure TypeScript helpers for
 * building clipped, deduplicated `ScanAnnotation[]` arrays from probe output.
 */

import type { AnnotationKind, ScanAnnotation, ViewportKind } from '../lib/types.ts';
import {
  ACCEPT_KEYWORDS_EN,
  ACCEPT_KEYWORDS_TR,
  AD_DOMAINS,
  CMP_SELECTORS,
  REJECT_KEYWORDS_EN,
  REJECT_KEYWORDS_TR,
} from './blocklists.ts';
import { clipRectToViewport, type FixedCandidate, type Rect, type ViewportSize } from './geometry.ts';

export interface ProbeScriptConfig {
  viewport: ViewportKind;
  viewportWidth: number;
  viewportHeight: number;
  pageHost: string;
}

export interface CookieBannerProbe {
  present: boolean;
  text: string;
  rects: Rect[];
  hasRejectButton: boolean;
  rejectProminenceOk: boolean;
  hasCloseButton: boolean;
  blocksScroll: boolean;
}

export interface PaywallProbe {
  jsonLdAccessible: boolean | null;
  overlayRects: Rect[];
  visibleWordCount: number;
  hasPaywallMarkers: boolean;
  hasLoginForm: boolean;
}

export interface DomProbeResult {
  title: string;
  bodySnippet: string;
  hasChallengeDom: boolean;
  fixedCandidates: FixedCandidate[];
  adRects: Rect[];
  adIframeCount: number;
  stickyBannerRects: Rect[];
  interstitialRects: Rect[];
  autoplayRects: Rect[];
  stickyChromeHeightRatio: number;
  cookieBanner: CookieBannerProbe;
  paywall: PaywallProbe;
  ttfbMs: number | null;
  lcpMs: number | null;
  cls: number | null;
  domNodeCount: number;
  inlineAdScriptCount: number;
  domMixedContentCount: number;
  hasHorizontalOverflow: boolean;
  hasViewportMeta: boolean;
  hasHtmlLang: boolean;
  totalImageCount: number;
  imagesMissingAltCount: number;
  baseFontSizePx: number | null;
  bodyContrastRatio: number | null;
  smallTapTargetCount: number;
  readableContentArea: number;
}

export interface AnnotationInputGroups {
  sideGutters: readonly Rect[];
  adRects: readonly Rect[];
  stickyBannerRects: readonly Rect[];
  interstitialRects: readonly Rect[];
  cookieRects: readonly Rect[];
  autoplayRects: readonly Rect[];
}

const ANNOTATION_LABEL_KEYS: Readonly<Record<AnnotationKind, string>> = {
  ad: 'report.annotations.ad',
  sticky: 'report.annotations.sticky',
  popup: 'report.annotations.popup',
  cookie: 'report.annotations.cookie',
  autoplay: 'report.annotations.autoplay',
};

function rectOverlapRatio(a: ScanAnnotation, b: ScanAnnotation): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) {
    return 0;
  }
  const inter = (x2 - x1) * (y2 - y1);
  const minArea = Math.min(a.w * a.h, b.w * b.h);
  return minArea > 0 ? inter / minArea : 0;
}

/**
 * Clips, rounds, deduplicates, and caps viewport annotation rectangles using
 * `report.annotations.*` i18n keys matching `src/i18n/{en,tr}.ts`.
 */
export function buildAnnotationsFromProbe(
  groups: AnnotationInputGroups,
  viewport: ViewportSize,
  maxItems = 40,
): ScanAnnotation[] {
  const out: ScanAnnotation[] = [];

  const pushGroup = (rects: readonly Rect[], kind: AnnotationKind, detail?: string): void => {
    for (const rect of rects) {
      if (out.length >= maxItems) {
        return;
      }
      const clipped = clipRectToViewport(rect, viewport);
      if (!clipped) {
        continue;
      }
      const x = Math.round(clipped.x);
      const y = Math.round(clipped.y);
      const w = Math.round(clipped.width);
      const h = Math.round(clipped.height);
      if (w < 4 || h < 4) {
        continue;
      }
      const candidate: ScanAnnotation = detail
        ? { x, y, w, h, kind, label_key: ANNOTATION_LABEL_KEYS[kind], detail }
        : { x, y, w, h, kind, label_key: ANNOTATION_LABEL_KEYS[kind] };

      const duplicate = out.some(
        (existing) => existing.kind === kind && rectOverlapRatio(existing, candidate) >= 0.85,
      );
      if (!duplicate) {
        out.push(candidate);
      }
    }
  };

  pushGroup(groups.sideGutters, 'ad', 'side_gutter');
  pushGroup(groups.adRects, 'ad');
  pushGroup(groups.stickyBannerRects, 'sticky');
  pushGroup(groups.interstitialRects, 'popup');
  pushGroup(groups.cookieRects, 'cookie');
  pushGroup(groups.autoplayRects, 'autoplay');

  return out;
}

/**
 * Builds a plain ES2022 async IIFE string for `page.evaluate(script)`.
 * Pass directly as a string so no bundler transforms inject `__name`.
 */
export function buildProbeScript(config: ProbeScriptConfig): string {
  const payload = JSON.stringify({
    viewport: config.viewport,
    vpW: config.viewportWidth,
    vpH: config.viewportHeight,
    pageHost: config.pageHost.toLowerCase(),
    cmpSelectors: CMP_SELECTORS,
    rejectTr: REJECT_KEYWORDS_TR,
    rejectEn: REJECT_KEYWORDS_EN,
    acceptTr: ACCEPT_KEYWORDS_TR,
    acceptEn: ACCEPT_KEYWORDS_EN,
    adDomains: AD_DOMAINS,
  });

  return `(async function () {
  var cfg = ${payload};
  var vpW = window.innerWidth || cfg.vpW;
  var vpH = window.innerHeight || cfg.vpH;
  var isDesktop = vpW >= 768;

  var escapeRe = function (s) {
    return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
  };
  var normSpace = function (s) {
    return (s || '').replace(/\\s+/g, ' ').trim();
  };
  var makeWordRe = function (phrase) {
    return new RegExp('(?:^|[^\\\\p{L}\\\\p{N}])' + escapeRe(phrase) + '(?:$|[^\\\\p{L}\\\\p{N}])', 'u');
  };

  var rejectTrRes = cfg.rejectTr.map(makeWordRe);
  var rejectEnRes = cfg.rejectEn.map(makeWordRe);
  var acceptTrRes = cfg.acceptTr.map(makeWordRe);
  var acceptEnEntries = cfg.acceptEn.map(function (p) { return { phrase: p, re: makeWordRe(p) }; });
  var disagreeRe = makeWordRe('disagree');
  var cookieTrRes = ['çerez', 'çerezler', 'çerezleri', 'kvkk', 'kişisel veri', 'aydınlatma metni', 'gizlilik tercihleri', 'onay yönetimi', 'veri işleme'].map(makeWordRe);
  var cookieEnRes = ['cookie', 'cookies', 'consent', 'gdpr', 'privacy preferences', 'manage preferences', 'your privacy choices', 'we value your privacy'].map(makeWordRe);

  var classifyButton = function (raw) {
    if (!raw) return null;
    var tr = normSpace(String(raw).toLocaleLowerCase('tr-TR'));
    var en = normSpace(String(raw).toLowerCase());
    for (var i = 0; i < rejectTrRes.length; i++) {
      if (rejectTrRes[i].test(tr)) return 'reject';
    }
    for (var j = 0; j < rejectEnRes.length; j++) {
      if (rejectEnRes[j].test(en)) return 'reject';
    }
    var hasDisagree = disagreeRe.test(en);
    for (var k = 0; k < acceptTrRes.length; k++) {
      if (acceptTrRes[k].test(tr)) return 'accept';
    }
    for (var m = 0; m < acceptEnEntries.length; m++) {
      var entry = acceptEnEntries[m];
      if (entry.phrase === 'agree' && hasDisagree) continue;
      if (entry.re.test(en)) return 'accept';
    }
    return null;
  };

  var hasCookieText = function (raw) {
    if (!raw) return false;
    var tr = normSpace(String(raw).toLocaleLowerCase('tr-TR'));
    var en = normSpace(String(raw).toLowerCase());
    for (var i = 0; i < cookieTrRes.length; i++) {
      if (cookieTrRes[i].test(tr)) return true;
    }
    for (var j = 0; j < cookieEnRes.length; j++) {
      if (cookieEnRes[j].test(en)) return true;
    }
    return false;
  };

  var matchesAdHost = function (urlStr) {
    if (!urlStr) return false;
    try {
      var h = new URL(urlStr, location.href).hostname.toLowerCase().replace(/\\.+$/, '');
      for (var i = 0; i < cfg.adDomains.length; i++) {
        var d = cfg.adDomains[i];
        if (h === d || h.endsWith('.' + d)) return true;
      }
    } catch (e) {}
    return false;
  };

  var toRect = function (domRect) {
    var x = Math.max(0, Math.min(vpW, domRect.left));
    var y = Math.max(0, Math.min(vpH, domRect.top));
    var x2 = Math.max(0, Math.min(vpW, domRect.right));
    var y2 = Math.max(0, Math.min(vpH, domRect.bottom));
    var w = x2 - x;
    var h = y2 - y;
    if (w <= 0 || h <= 0) return null;
    return { x: x, y: y, width: w, height: h };
  };

  var isVisibleEl = function (el, style) {
    if (!el || !style) return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    var opacity = parseFloat(style.opacity || '1');
    if (isNaN(opacity) || opacity <= 0.05) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vpH && r.left < vpW;
  };

  var hasAdAttr = function (el) {
    var marker = [
      el.id || '',
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('name') || '',
      el.getAttribute('title') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-ad') || '',
      el.getAttribute('data-ad-slot') || '',
      el.getAttribute('data-ad-client') || '',
      el.getAttribute('data-google-query-id') || ''
    ].join(' ').toLowerCase();
    if (/adsbygoogle|google_ads_iframe|div-gpt-ad|doubleclick|taboola|outbrain|ad-banner|ad-slot|adslot|sticky-ad|masthead-ad|reklam|sponsored-ad/.test(marker)) {
      return true;
    }
    if (el.hasAttribute('data-ad') || el.hasAttribute('data-ad-slot') || el.hasAttribute('data-ad-client') || el.hasAttribute('data-google-query-id')) {
      return true;
    }
    if (el.tagName === 'IFRAME' && matchesAdHost(el.getAttribute('src') || '')) {
      return true;
    }
    return false;
  };

  var parseRgb = function (colorStr) {
    if (!colorStr) return null;
    var m = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/i.exec(colorStr);
    if (!m) return null;
    var a = m[4] === undefined ? 1 : parseFloat(m[4]);
    return { r: parseInt(m[1], 10), g: parseInt(m[2], 10), b: parseInt(m[3], 10), a: a };
  };

  var relLum = function (c) {
    var chan = function (v) {
      var s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
  };

  var contrastRatio = function (c1, c2) {
    var l1 = relLum(c1);
    var l2 = relLum(c2);
    var hi = Math.max(l1, l2);
    var lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  };

  var effectiveBg = function (el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var bg = parseRgb(getComputedStyle(cur).backgroundColor);
      if (bg && bg.a >= 0.85) return bg;
      cur = cur.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  var bodyText = (document.body && document.body.innerText) ? document.body.innerText : '';
  var trimmedBody = normSpace(bodyText);
  var visibleWordCount = trimmedBody ? trimmedBody.split(' ').length : 0;

  // 1. WAF challenge DOM markers
  var hasChallengeDom = Boolean(
    document.querySelector('#cf-challenge-running, .cf-browser-verification, #challenge-form, #challenge-stage, #px-captcha, #ddos-guard, iframe[src*="cdn-cgi/challenge-platform"], script[src*="/cdn-cgi/challenge-platform/"], iframe[src*="captcha-delivery.com"]')
  );
  if (!hasChallengeDom && visibleWordCount < 150) {
    if (document.querySelector('.cf-turnstile, .g-recaptcha, .h-captcha')) {
      hasChallengeDom = true;
    }
  }

  // 2. JSON-LD paywall metadata
  var jsonLdAccessible = null;
  var ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
  var inspectLd = function (node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) inspectLd(node[i]);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, 'isAccessibleForFree')) {
      var val = node.isAccessibleForFree;
      if (val === false || String(val).toLowerCase() === 'false') {
        jsonLdAccessible = false;
      } else if ((val === true || String(val).toLowerCase() === 'true') && jsonLdAccessible !== false) {
        jsonLdAccessible = true;
      }
    }
    if (node['@graph']) inspectLd(node['@graph']);
  };
  for (var li = 0; li < ldScripts.length; li++) {
    try {
      inspectLd(JSON.parse(ldScripts[li].textContent || ''));
    } catch (e) {}
  }

  // 3. Identify cookie/consent banners first so they are strictly excluded from ad unions
  var cmpRoots = [];
  var isDescendantOfAny = function (el, list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i] !== el && list[i].contains(el)) return true;
    }
    return false;
  };
  var isInsideAny = function (el, list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i] === el || list[i].contains(el)) return true;
    }
    return false;
  };

  for (var si = 0; si < cfg.cmpSelectors.length; si++) {
    var nodes;
    try {
      nodes = document.querySelectorAll(cfg.cmpSelectors[si]);
    } catch (e) {
      continue;
    }
    for (var ni = 0; ni < nodes.length; ni++) {
      var node = nodes[ni];
      var st = getComputedStyle(node);
      if (isVisibleEl(node, st)) {
        var r = toRect(node.getBoundingClientRect());
        if (r && r.width >= 100 && r.height >= 36 && cmpRoots.indexOf(node) === -1) {
          cmpRoots.push(node);
        }
      }
    }
  }

  var fixedCandidates = [];
  var adRects = [];
  var stickyBannerRects = [];
  var interstitialRects = [];
  var paywallOverlayRects = [];
  var stickyChromeRanges = [];
  var allEls = document.getElementsByTagName('*');
  var scanIndices = [];
  if (allEls.length <= 4000) {
    for (var siAll = 0; siAll < allEls.length; siAll++) scanIndices.push(siAll);
  } else {
    for (var siHead = 0; siHead < 2000; siHead++) scanIndices.push(siHead);
    for (var siTail = allEls.length - 2000; siTail < allEls.length; siTail++) scanIndices.push(siTail);
  }
  var skipTags = { HTML: 1, HEAD: 1, SCRIPT: 1, STYLE: 1, META: 1, LINK: 1, NOSCRIPT: 1, OPTION: 1 };
  var cookieAckRe = /^(?:tamam|anlad[ıi]m|kapat|ok|okay|close|dismiss)$/i;
  var containsAny = function (el, list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i] !== el && el.contains(list[i])) return true;
    }
    return false;
  };

  for (var ei = 0; ei < scanIndices.length; ei++) {
    var el = allEls[scanIndices[ei]];
    if (skipTags[el.tagName]) continue;
    var style = getComputedStyle(el);
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    if (!isVisibleEl(el, style)) continue;
    var rect = toRect(el.getBoundingClientRect());
    if (!rect || rect.width < 20 || rect.height < 20) continue;

    if (cmpRoots.indexOf(el) === -1 && !isInsideAny(el, cmpRoots)) {
      var aria = el.getAttribute('aria-label') || '';
      var rawElText = normSpace(el.innerText || el.textContent || '');
      var elText = rawElText.slice(0, 800);
      var looksLikeCookie =
        el !== document.body &&
        el !== document.documentElement &&
        rawElText.length > 0 &&
        rawElText.length <= 2500 &&
        hasCookieText(aria + ' ' + elText) &&
        !hasAdAttr(el);
      if (looksLikeCookie) {
        var controls = el.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');
        var hasConsentBtn = false;
        for (var ci = 0; ci < controls.length; ci++) {
          var bt = normSpace(controls[ci].innerText || controls[ci].value || controls[ci].getAttribute('aria-label') || '');
          if (
            classifyButton(bt) ||
            cookieAckRe.test(bt.toLocaleLowerCase('tr-TR')) ||
            cookieAckRe.test(bt.toLowerCase())
          ) {
            hasConsentBtn = true;
            break;
          }
        }
        if (hasConsentBtn) {
          cmpRoots.push(el);
          continue;
        }
      }
    }
  }

  // Keep only outermost cookie roots
  var outerCmpRoots = cmpRoots.filter(function (el) { return !isDescendantOfAny(el, cmpRoots); });
  var cookieRects = [];
  var cookieTextParts = [];
  var cookieHasReject = false;
  var cookieHasClose = false;
  var cookieRejectProminenceOk = false;
  var bestReject = null;
  var bestAccept = null;

  var inspectCmpControls = function (root) {
    var controls = root.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');
    for (var i = 0; i < controls.length; i++) {
      var ctrl = controls[i];
      var st = getComputedStyle(ctrl);
      if (!isVisibleEl(ctrl, st)) continue;
      var cr = ctrl.getBoundingClientRect();
      var label = normSpace(ctrl.innerText || ctrl.value || ctrl.getAttribute('aria-label') || '');
      var aria = (ctrl.getAttribute('aria-label') || '').toLowerCase();
      if (/close|kapat|dismiss/.test(aria) || label === '×' || label === '✕' || label.toLowerCase() === 'close' || label.toLocaleLowerCase('tr-TR') === 'kapat') {
        cookieHasClose = true;
      }
      var kind = classifyButton(label);
      if (!kind) continue;
      var info = {
        area: cr.width * cr.height,
        fontSize: parseFloat(st.fontSize || '14') || 14,
        opacity: parseFloat(st.opacity || '1')
      };
      if (kind === 'reject') {
        cookieHasReject = true;
        if (!bestReject || info.area > bestReject.area) bestReject = info;
      } else if (kind === 'accept') {
        if (!bestAccept || info.area > bestAccept.area) bestAccept = info;
      }
    }
  };

  for (var ri = 0; ri < outerCmpRoots.length; ri++) {
    var cRoot = outerCmpRoots[ri];
    var cRect = toRect(cRoot.getBoundingClientRect());
    if (cRect) cookieRects.push(cRect);
    cookieTextParts.push(normSpace((cRoot.innerText || '').slice(0, 1200)));
    inspectCmpControls(cRoot);
    if (cRoot.shadowRoot) {
      inspectCmpControls(cRoot.shadowRoot);
    }
  }

  if (cookieHasReject && bestReject) {
    if (!bestAccept) {
      cookieRejectProminenceOk = bestReject.opacity >= 0.7;
    } else {
      cookieRejectProminenceOk =
        bestReject.opacity >= 0.7 &&
        bestReject.area >= bestAccept.area * 0.65 &&
        bestReject.fontSize >= bestAccept.fontSize * 0.85;
    }
  }

  var htmlStyle = getComputedStyle(document.documentElement);
  var bodyStyle = document.body ? getComputedStyle(document.body) : null;
  var scrollLocked =
    htmlStyle.overflow === 'hidden' ||
    htmlStyle.overflowY === 'hidden' ||
    (bodyStyle && (bodyStyle.overflow === 'hidden' || bodyStyle.overflowY === 'hidden'));
  var cookieBlocksScroll = Boolean(outerCmpRoots.length > 0 && scrollLocked);

  // 4. Scan fixed/sticky non-cookie elements
  var maxTopHeaderHeight = isDesktop ? 80 : 64;
  for (var fi = 0; fi < scanIndices.length; fi++) {
    var fel = allEls[scanIndices[fi]];
    if (skipTags[fel.tagName]) continue;
    var adFlag = hasAdAttr(fel);
    if (isInsideAny(fel, outerCmpRoots)) continue;
    if (!adFlag && containsAny(fel, outerCmpRoots)) continue;
    var fStyle = getComputedStyle(fel);
    if (fStyle.position !== 'fixed' && fStyle.position !== 'sticky') continue;
    if (!isVisibleEl(fel, fStyle)) continue;
    var fRect = toRect(fel.getBoundingClientRect());
    if (!fRect || fRect.width < 20 || fRect.height < 20) continue;

    var zIdx = parseInt(fStyle.zIndex || '0', 10);
    if (isNaN(zIdx)) zIdx = 0;
    var fRole = (fel.getAttribute('role') || '').toLowerCase();
    var isAsideNav =
      !adFlag &&
      (fel.tagName === 'ASIDE' || fRole === 'complementary') &&
      Boolean(fel.querySelector('nav, [role="navigation"]'));
    var tagNav =
      fel.tagName === 'HEADER' ||
      fel.tagName === 'NAV' ||
      fRole === 'navigation' ||
      isAsideNav;
    var compactTopNav = !adFlag && fRect.y <= 8 && fRect.height < maxTopHeaderHeight && fRect.width >= vpW * 0.5;
    var isNav = Boolean(tagNav || compactTopNav);

    fixedCandidates.push({
      x: fRect.x,
      y: fRect.y,
      width: fRect.width,
      height: fRect.height,
      zIndex: zIdx,
      hasAdMarker: adFlag,
      isCookieBanner: false,
      isNav: isNav,
      tag: fel.tagName.toLowerCase()
    });

    var areaRatio = (fRect.width * fRect.height) / (vpW * vpH);
    var hasBgOverlay = false;
    var fBg = parseRgb(fStyle.backgroundColor);
    if (fBg && fBg.a >= 0.25 && areaRatio >= 0.5) {
      hasBgOverlay = true;
    }

    if (fRect.width >= vpW * 0.5 && (fRect.y <= 8 || fRect.y + fRect.height >= vpH - 8) && !adFlag) {
      if (fRect.height <= vpH * 0.45) {
        stickyChromeRanges.push([fRect.y, fRect.y + fRect.height]);
      }
    }

    if (compactTopNav) {
      continue;
    }

    var containsPw = Boolean(fel.querySelector('input[type="password"]'));
    if (containsPw && areaRatio >= 0.3) {
      paywallOverlayRects.push(fRect);
      continue;
    }

    if (areaRatio >= 0.35 && (zIdx >= 40 || hasBgOverlay || fRole === 'dialog')) {
      interstitialRects.push(fRect);
      paywallOverlayRects.push(fRect);
    } else if (adFlag) {
      adRects.push(fRect);
    } else if (fRect.width >= vpW * 0.55 && fRect.height >= 40 && fRect.height <= vpH * 0.3 && (fRect.y + fRect.height >= vpH - 12 || fRect.y <= 12)) {
      if (!tagNav) {
        stickyBannerRects.push(fRect);
      }
    }
  }

  // Also check explicit non-cookie paywall markers
  var paywallEls = document.querySelectorAll('.tp-modal, .tp-backdrop, .piano-offer, [data-testid*="paywall" i], [class*="paywall" i], [id*="paywall" i], [class*="subscriber-gate" i], [class*="meter-wall" i]');
  var hasPaywallMarkers = false;
  for (var pi = 0; pi < paywallEls.length; pi++) {
    var pEl = paywallEls[pi];
    if (isInsideAny(pEl, outerCmpRoots) || (!hasAdAttr(pEl) && containsAny(pEl, outerCmpRoots))) continue;
    var pStyle = getComputedStyle(pEl);
    if (isVisibleEl(pEl, pStyle)) {
      var pRect = toRect(pEl.getBoundingClientRect());
      if (pRect && pRect.width >= 80 && pRect.height >= 60) {
        hasPaywallMarkers = true;
        paywallOverlayRects.push(pRect);
      }
    }
  }

  // Check visible login password input
  var pwInputs = document.querySelectorAll('input[type="password"]');
  var hasLoginForm = false;
  for (var wi = 0; wi < pwInputs.length; wi++) {
    var pwi = pwInputs[wi];
    if (isVisibleEl(pwi, getComputedStyle(pwi))) {
      hasLoginForm = true;
      break;
    }
  }

  // 5. Ad iframes & container slots (deduplicate nested containers)
  var rawAdContainers = [];
  var adSel = 'iframe, ins.adsbygoogle, [data-ad], [data-ad-slot], [data-ad-client], [data-google-query-id], [id^="div-gpt-ad"], [id^="google_ads_iframe"], [class*="taboola" i], [class*="outbrain" i], .reklam, [id*="reklam" i], [class*="ad-banner" i], [class*="sticky-ad" i]';
  var adNodes = document.querySelectorAll(adSel);
  for (var ai = 0; ai < adNodes.length; ai++) {
    var aEl = adNodes[ai];
    if (isInsideAny(aEl, outerCmpRoots)) continue;
    if (!hasAdAttr(aEl)) continue;
    var aStyle = getComputedStyle(aEl);
    if (!isVisibleEl(aEl, aStyle)) continue;
    var aRect = toRect(aEl.getBoundingClientRect());
    if (!aRect || aRect.width < 24 || aRect.height < 24) continue;
    rawAdContainers.push(aEl);
    adRects.push(aRect);
  }
  var outerAdContainers = rawAdContainers.filter(function (el) { return !isDescendantOfAny(el, rawAdContainers); });

  // 6. Autoplay videos
  var autoplayRects = [];
  var videos = document.querySelectorAll('video');
  for (var vi = 0; vi < videos.length; vi++) {
    var vid = videos[vi];
    if (isInsideAny(vid, outerCmpRoots)) continue;
    var vStyle = getComputedStyle(vid);
    if (!isVisibleEl(vid, vStyle)) continue;
    var vRect = toRect(vid.getBoundingClientRect());
    if (!vRect || vRect.width < 80 || vRect.height < 60) continue;
    if (vid.hasAttribute('autoplay') || (!vid.paused && !vid.ended && vid.readyState >= 2)) {
      autoplayRects.push(vRect);
    }
  }

  // Merge vertical sticky chrome intervals
  var stickyChromeHeightRatio = 0;
  if (stickyChromeRanges.length > 0) {
    stickyChromeRanges.sort(function (a, b) { return a[0] - b[0]; });
    var totalH = 0;
    var cs = stickyChromeRanges[0][0];
    var ce = stickyChromeRanges[0][1];
    for (var hi = 1; hi < stickyChromeRanges.length; hi++) {
      if (stickyChromeRanges[hi][0] <= ce) {
        if (stickyChromeRanges[hi][1] > ce) ce = stickyChromeRanges[hi][1];
      } else {
        totalH += ce - cs;
        cs = stickyChromeRanges[hi][0];
        ce = stickyChromeRanges[hi][1];
      }
    }
    totalH += ce - cs;
    stickyChromeHeightRatio = Math.min(1, Math.max(0, totalH / vpH));
  }

  // 7. Performance metrics
  var ttfbMs = null;
  try {
    var navEntries = performance.getEntriesByType('navigation');
    if (navEntries && navEntries.length > 0) {
      var nav = navEntries[0];
      var val = nav.responseStart - nav.requestStart;
      if (!isNaN(val) && val >= 0) ttfbMs = Math.round(val);
    }
  } catch (e) {}

  var lcpMs = null;
  var cls = null;
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      await new Promise(function (resolve) {
        var lcpObs;
        var clsObs;
        var clsTotal = 0;
        var sawCls = false;
        try {
          lcpObs = new PerformanceObserver(function (list) {
            var entries = list.getEntries();
            if (entries.length > 0) {
              lcpMs = Math.round(entries[entries.length - 1].startTime);
            }
          });
          lcpObs.observe({ type: 'largest-contentful-paint', buffered: true });
        } catch (e) {}
        try {
          clsObs = new PerformanceObserver(function (list) {
            sawCls = true;
            var entries = list.getEntries();
            for (var i = 0; i < entries.length; i++) {
              if (!entries[i].hadRecentInput) {
                clsTotal += entries[i].value || 0;
              }
            }
          });
          clsObs.observe({ type: 'layout-shift', buffered: true });
        } catch (e) {}
        setTimeout(function () {
          if (lcpObs) lcpObs.disconnect();
          if (clsObs) clsObs.disconnect();
          if (sawCls) cls = Math.round(clsTotal * 1000) / 1000;
          resolve();
        }, 60);
      });
    } catch (e) {}
  }

  // 8. Inline ad scripts & DOM mixed content
  var inlineAdScriptCount = 0;
  var scripts = document.querySelectorAll('script[src]');
  for (var sci = 0; sci < scripts.length; sci++) {
    if (matchesAdHost(scripts[sci].getAttribute('src') || '')) {
      inlineAdScriptCount += 1;
    }
  }

  var domMixedContentCount = 0;
  if (location.protocol === 'https:') {
    domMixedContentCount = document.querySelectorAll('img[src^="http://"], script[src^="http://"], iframe[src^="http://"], link[rel="stylesheet"][href^="http://"]').length;
  }

  // 9. Layout & accessibility metrics
  var hasHorizontalOverflow = document.documentElement.scrollWidth > vpW + 2;
  var hasViewportMeta = Boolean(document.querySelector('meta[name="viewport"]'));
  var hasHtmlLang = Boolean((document.documentElement.getAttribute('lang') || '').trim());

  var imgs = document.querySelectorAll('img');
  var totalImageCount = 0;
  var imagesMissingAltCount = 0;
  for (var imi = 0; imi < imgs.length; imi++) {
    var ir = imgs[imi].getBoundingClientRect();
    if (ir.width >= 16 && ir.height >= 16) {
      totalImageCount += 1;
      if (!imgs[imi].hasAttribute('alt')) {
        imagesMissingAltCount += 1;
      }
    }
  }

  var sampleTextEl = document.querySelector('main p, article p, p') || document.body || document.documentElement;
  var sampleStyle = sampleTextEl ? getComputedStyle(sampleTextEl) : null;
  var baseFontSizePx = bodyStyle ? (parseFloat(bodyStyle.fontSize || '') || null) : null;
  var bodyContrastRatio = null;
  if (sampleTextEl && sampleStyle) {
    var fg = parseRgb(sampleStyle.color);
    var bg = effectiveBg(sampleTextEl);
    if (fg && bg) {
      bodyContrastRatio = Math.round(contrastRatio(fg, bg) * 100) / 100;
    }
  }

  var smallTapTargetCount = 0;
  var tapNodes = document.querySelectorAll('a[href], button, input:not([type="hidden"]), select, textarea, [role="button"]');
  var maxTapCheck = Math.min(tapNodes.length, 400);
  for (var ti = 0; ti < maxTapCheck; ti++) {
    var tel = tapNodes[ti];
    if (tel.tagName === 'A' && tel.closest('p')) continue;
    var tStyle = getComputedStyle(tel);
    if (!isVisibleEl(tel, tStyle)) continue;
    var tr = tel.getBoundingClientRect();
    if (tr.width > 0 && tr.height > 0 && (tr.width < 24 || tr.height < 24)) {
      smallTapTargetCount += 1;
    }
  }

  var readableContentArea = 0;
  var contentNodes = document.querySelectorAll('main, article, [role="main"]');
  for (var coi = 0; coi < contentNodes.length; coi++) {
    var cEl = contentNodes[coi];
    if (isDescendantOfAny(cEl, Array.prototype.slice.call(contentNodes))) continue;
    var cR = toRect(cEl.getBoundingClientRect());
    if (cR) readableContentArea += cR.width * cR.height;
  }
  if (readableContentArea === 0 && visibleWordCount >= 40) {
    readableContentArea = vpW * vpH * 0.5;
  }

  return {
    title: document.title || '',
    bodySnippet: bodyText.slice(0, 2000),
    hasChallengeDom: hasChallengeDom,
    fixedCandidates: fixedCandidates,
    adRects: adRects,
    adIframeCount: outerAdContainers.length,
    stickyBannerRects: stickyBannerRects,
    interstitialRects: interstitialRects,
    autoplayRects: autoplayRects,
    stickyChromeHeightRatio: stickyChromeHeightRatio,
    cookieBanner: {
      present: outerCmpRoots.length > 0,
      text: cookieTextParts.join(' ').slice(0, 1200),
      rects: cookieRects,
      hasRejectButton: cookieHasReject,
      rejectProminenceOk: cookieRejectProminenceOk,
      hasCloseButton: cookieHasClose,
      blocksScroll: cookieBlocksScroll
    },
    paywall: {
      jsonLdAccessible: jsonLdAccessible,
      overlayRects: paywallOverlayRects,
      visibleWordCount: visibleWordCount,
      hasPaywallMarkers: hasPaywallMarkers,
      hasLoginForm: hasLoginForm
    },
    ttfbMs: ttfbMs,
    lcpMs: lcpMs,
    cls: cls,
    domNodeCount: allEls.length,
    inlineAdScriptCount: inlineAdScriptCount,
    domMixedContentCount: domMixedContentCount,
    hasHorizontalOverflow: hasHorizontalOverflow,
    hasViewportMeta: hasViewportMeta,
    hasHtmlLang: hasHtmlLang,
    totalImageCount: totalImageCount,
    imagesMissingAltCount: imagesMissingAltCount,
    baseFontSizePx: baseFontSizePx,
    bodyContrastRatio: bodyContrastRatio,
    smallTapTargetCount: smallTapTargetCount,
    readableContentArea: readableContentArea
  };
})()`;
}
