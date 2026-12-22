/**
 * Curated global and Turkish ad/tracker blocklists, CMP consent selectors,
 * bilingual Reject/Accept keywords, and standard Chrome User-Agent strings.
 *
 * Host lists stay intentionally specific (dedicated ad/tracker domains or
 * exact service subdomains) to avoid false positives on first-party content.
 * `AD_DOMAINS` and `TRACKER_DOMAINS` are kept strictly DNS-suffix-disjoint so
 * no host matches both lists; callers should still apply most-specific
 * (longest suffix) matching when classifying URLs to prevent double-counting.
 */

export const AD_DOMAINS: readonly string[] = [
  // Google ad stack
  'doubleclick.net',
  'googlesyndication.com',
  'googletagservices.com',
  'googleadservices.com',
  'adservice.google.com',
  '2mdn.net',
  'imasdk.googleapis.com',

  // Global ad exchanges, DSPs, SSPs, RTB & native ad widgets
  'criteo.com',
  'criteo.net',
  'taboola.com',
  'outbrain.com',
  'outbrainimg.com',
  'teads.tv',
  'adform.net',
  'adform.com',
  'mgid.com',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'adnxs.com',
  'media.net',
  'amazon-adsystem.com',
  'prebid.cloud',
  'casalemedia.com',
  'indexww.com',
  'smartadserver.com',
  'equativ.com',
  'yieldmo.com',
  'triplelift.com',
  '3lift.com',
  'sharethrough.com',
  'sovrn.com',
  'lijit.com',
  'advertising.com',
  'adroll.com',
  'bidswitch.net',
  'demdex.net',
  'krxd.net',
  'rlcdn.com',
  'pub.network',
  'snigelweb.com',
  'ezoic.net',
  'mediavine.com',
  'raptive.com',
  'adthrive.com',
  'freestar.com',
  'playwire.com',
  'revcontent.com',
  'zergnet.com',
  'nativo.com',
  'zemanta.com',
  'kargo.com',
  'gumgum.com',
  'seedtag.com',
  'inmobi.com',
  'unityads.unity3d.com',
  'vungle.com',
  'applovin.com',
  'ironsrc.com',
  'chartboost.com',
  'adcolony.com',
  'popads.net',
  'popcash.net',
  'propellerads.com',
  'exoclick.com',
  'trafficjunky.net',
  'adsafeprotected.com',
  'moatads.com',
  'doubleverify.com',
  'id5-sync.com',
  'crwdcntrl.net',
  'bluekai.com',
  'exelator.com',
  'eyeota.net',
  'turn.com',
  'adsrvr.org',
  'serving-sys.com',
  'sizmek.com',
  'flashtalking.com',
  'innovid.com',
  'spotxchange.com',
  'springserve.com',
  'aniview.com',
  'connatix.com',
  'primis.tech',
  'vidazoo.com',
  'ex.co',
  'adskeeper.com',
  'dianomi.com',
  'bidvertiser.com',
  'engageya.com',
  'wordego.com',
  'membrana.media',
  'vidcrunch.com',
  'static.ads-twitter.com',
  'ads.yahoo.com',

  // Turkish ad networks & publisher ad hosts
  'virgul.com',
  'reklamstore.com',
  'admost.com',
  'admatic.com.tr',
  'medyanetads.com',
  'ad.medyanet.com.tr',
  'reklamz.com',
  'adtarget.com.tr',
  'adhood.com',
  'reklamaction.com',
  'gelirortaklari.com',
  'adverport.com',
  'adplus.com.tr',
  'reklam.hurriyet.com.tr',
  'reklam.milliyet.com.tr',
  'reklam.sabah.com.tr',
  'ads.turkuvazmedya.com.tr',
] as const;

export const TRACKER_DOMAINS: readonly string[] = [
  // Analytics, tag managers & performance beacons
  'google-analytics.com',
  'googletagmanager.com',
  'analytics.google.com',
  'mc.yandex.ru',
  'mc.yandex.com',
  'gemius.pl',
  'gemius.com.tr',
  'scorecardresearch.com',
  'quantserve.com',
  'quantcount.com',
  'comscore.com',
  'chartbeat.com',
  'chartbeat.net',
  'parsely.com',
  'imrworldwide.com',
  'newrelic.com',
  'nr-data.net',
  'mixpanel.com',
  'amplitude.com',
  'segment.io',
  'segment.com',
  'heapanalytics.com',
  'kissmetrics.com',
  'matomo.cloud',
  'piwik.pro',

  // Social & advertising conversion pixels
  'connect.facebook.net',
  'pixel.facebook.com',
  'analytics.tiktok.com',
  'bat.bing.com',
  'snap.licdn.com',
  'px.ads.linkedin.com',
  'tr.snapchat.com',
  'sc-static.net',
  'ct.pinterest.com',
  'analytics.twitter.com',

  // Heatmaps & session replay
  'hotjar.com',
  'hotjar.io',
  'clarity.ms',
  'mouseflow.com',
  'fullstory.com',
  'luckyorange.com',
  'crazyegg.com',
  'smartlook.com',
  'contentsquare.net',
  'inspectlet.com',
  'logrocket.io',

  // Cross-site identity, attribution & A/B tracking
  'omtrdc.net',
  '2o7.net',
  'everesttech.net',
  'agkn.com',
  'tapad.com',
  'liadm.com',
  'pippio.com',
  'branch.io',
  'appsflyer.com',
  'adjust.com',
  'braze.com',
  'klaviyo.com',
  'hs-analytics.net',
  'hs-scripts.com',
  'marketo.net',
  'pardot.com',
  'optimizely.com',
  'vwo.com',
  'abtasty.com',
  'kameleoon.eu',

  // Turkish / regional personalization & marketing trackers
  'segmentify.com',
  'useinsider.com',
  'visilabs.net',
  'euromsg.com',
  'dengage.com',
] as const;

/** Known CMP / KVKK / GDPR cookie consent dialog CSS selectors. */
export const CMP_SELECTORS: readonly string[] = [
  '#onetrust-banner-sdk',
  '#onetrust-consent-sdk',
  '#CybotCookiebotDialog',
  '#CybotCookiebotDialogBody',
  '#didomi-host',
  '#didomi-notice',
  '#didomi-popup',
  '.qc-cmp2-container',
  '.qc-cmp-ui-container',
  '#usercentrics-root',
  '#usercentrics-cmp-ui',
  '[id^="sp_message_container_"]',
  '.sp_message_container',
  '#truste-consent-track',
  '#consent_blackbar',
  '.truste_overlay',
  '.fc-consent-root',
  '.klaro .cookie-notice',
  '.klaro .cookie-modal',
  '.cmplz-cookiebanner',
  '.cky-consent-container',
  '.cky-modal',
  '.osano-cm-window',
  '.osano-cm-dialog',
  '#iubenda-cs-banner',
  '#cookie-law-info-bar',
  '#cookie-notice',
  '.cc-window',
  '.cc-banner',
  '.gdpr-banner',
  '.kvkk-banner',
  '[role="dialog"][aria-label*="cookie" i]',
  '[role="dialog"][aria-label*="consent" i]',
  // CSS `i` only folds ASCII, so keep both lowercase `ç` and uppercase `Ç` variants.
  '[role="dialog"][aria-label*="çerez" i]',
  '[role="dialog"][aria-label*="Çerez" i]',
  '[role="dialog"][aria-label*="kvkk" i]',
] as const;

/**
 * English consent-reject button/link keywords.
 * Matching contract: normalize whitespace and compare using exact or word-boundary
 * matching (not raw substring `includes`), and evaluate reject keywords BEFORE
 * accept keywords so negative phrases never false-match accept lists.
 */
export const REJECT_KEYWORDS_EN: readonly string[] = [
  'reject all',
  'reject',
  'decline all',
  'decline',
  'deny all',
  'deny',
  'refuse all',
  'refuse',
  'only necessary',
  'necessary only',
  'essential only',
  'only essential',
  'strictly necessary only',
  'continue without accepting',
  'do not accept',
  'opt out',
] as const;

/**
 * Turkish consent-reject button/link keywords.
 * Matching contract: normalize candidate text with `toLocaleLowerCase('tr-TR')`
 * (handles `İ`/`I`/`Ç` folding properly) and use exact or word-boundary matching.
 * Ambiguous short tokens like `'ret'` are intentionally excluded so substring
 * checks cannot false-match words like `ücretsiz` or `ziyaret`.
 */
export const REJECT_KEYWORDS_TR: readonly string[] = [
  'tümünü reddet',
  'hepsini reddet',
  'isteğe bağlıları reddet',
  'çerezleri reddet',
  'reddet',
  'zorunlu çerezlerle devam et',
  'yalnızca zorunlu',
  'sadece zorunlu',
  'yalnızca gerekli',
  'sadece gerekli',
  'kabul etmiyorum',
  'vazgeç',
] as const;

/**
 * English consent-accept button/link keywords.
 * WARNING: `'agree'` is a substring of `'disagree'`. Always use exact or
 * word-boundary matching (excluding `'disagree'`), and check reject keywords
 * before accept keywords.
 */
export const ACCEPT_KEYWORDS_EN: readonly string[] = [
  'accept all',
  'accept cookies',
  'accept',
  'allow all',
  'allow cookies',
  'consent to all',
  'i agree',
  'agree',
  'ok, i agree',
  'got it',
] as const;

/**
 * Turkish consent-accept button/link keywords.
 * Matching contract: normalize candidate text with `toLocaleLowerCase('tr-TR')`,
 * use exact or word-boundary matching, and evaluate `REJECT_KEYWORDS_TR` first
 * (e.g. so `'kabul etmiyorum'` never matches `'kabul et'`).
 */
export const ACCEPT_KEYWORDS_TR: readonly string[] = [
  'tümünü kabul et',
  'hepsini kabul et',
  'tüm çerezleri kabul et',
  'çerezleri kabul et',
  'kabul ediyorum',
  'kabul et',
  'tümünü onayla',
  'onayla',
  'tümüne izin ver',
  'hepsine izin ver',
  'izin ver',
] as const;

/** Bilingual cookie/consent banner keywords shared between DOM probe script and detectors. */
export const COOKIE_BANNER_KEYWORDS_TR: readonly string[] = [
  'çerez',
  'çerezler',
  'çerezleri',
  'kvkk',
  'kişisel veri',
  'kişisel veriler',
  'aydınlatma metni',
  'gizlilik tercihleri',
  'onay yönetimi',
  'veri işleme',
] as const;

export const COOKIE_BANNER_KEYWORDS_EN: readonly string[] = [
  'cookie',
  'cookies',
  'consent',
  'gdpr',
  'privacy preferences',
  'manage preferences',
  'your privacy choices',
  'we value your privacy',
] as const;

/** Standard reduced Chrome User-Agent strings so ad networks serve real rendered layouts. */
export const STANDARD_CHROME_UA_DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

export const STANDARD_CHROME_UA_MOBILE =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36';
