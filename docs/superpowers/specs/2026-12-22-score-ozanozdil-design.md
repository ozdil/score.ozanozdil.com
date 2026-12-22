# Design Document: `score.ozanozdil.com`

**Date:** 2026-12-22
**Status:** Ready for Approval (builder check completed & resolved)
**Target repository:** `ozdil/score.ozanozdil.com` (public, open-source methodology)
**Target domain:** `https://score.ozanozdil.com`

---

## 1. Intent & Why

Modern news portals and high-traffic websites routinely bury readable content under sticky side-gutter ads, fixed bottom banners, intrusive pop-ups, deceptive cookie dialogs, and dozens of third-party trackers (see the motivating `memurlar.net` desktop capture: double side-gutter shopping ads, a fixed bottom ad banner with a tiny close button, and a floating cookie notice covering footer links). Users also face hidden security and privacy risks on the same pages.

`score.ozanozdil.com` provides a calm, objective, bilingual (EN/TR) web page quality grader and Top 100 leaderboard that **actually renders pages in a real headless browser** on both desktop and mobile, quantifies visual intrusion alongside security, speed, and layout hygiene, and presents transparent, reproducible evidence.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Measure real rendered page quality across **Desktop (`1440×900`)** and **Mobile (`390×844`)** using a real headless Chromium browser plus HTTP/security analysis.
- Grade pages on a 0–100 scale (`A+` through `F`) weighted toward reading comfort and ad/pop-up intrusion (**40%**), security & privacy (**25%**), speed & performance (**20%**), and layout/mobile/accessibility (**15%**).
- Publish a single **Top 100** leaderboard (default high → low, one-click reverse) filterable by category and country, beginning with a **25–30 site calibration spike** (including `memurlar.net`) and expanding to 100 if Cloudflare Browser Run's WAF block rate is **≤ 30%**.
- Support optional **Sample Content Page** (e.g., an article page) alongside a site's **Homepage** inside the same site report, using their average on the leaderboard when both exist.
- Show **annotated screenshot evidence** (interactive red bounding boxes labeling detected ads, sticky overlays, and cookie walls) with scan timestamp, observed scan region, and an appeal/re-scan link.
- Keep the entire scoring rubric and codebase **open source** (`ozdil/score.ozanozdil.com`) for credibility against fairness objections.
- Ship with **bilingual EN/TR UI** (auto-detected from `Accept-Language` with one-click toggle) and exact visual/component parity with `ozanozdil.com`.
- Provide **language-neutral dynamic OG share cards (PNG)** and **embeddable SVG badges** (`/badge/[domain].svg`).
- Provide **weekly automated re-scans** via Cron, manual re-scans, and score delta (`▲/▼`) + history sparklines.
- Protect v1 against abuse by restricting active scans to **admin only**, while letting visitors search existing reports, submit **Scan Suggestions** (Turnstile-protected), and submit **Appeals / Re-scan / Removal Requests** (`/itiraz`, Turnstile-protected).

### Non-Goals (v1)
- Public, unauthenticated on-demand URL scanning (deferred to v2; architecture leaves a clean seam).
- Full multi-page site crawling (only Homepage + optional 1 curated Sample Content Page per site).
- AI/LLM-generated visual critiques of screenshots.
- User accounts, voting, comments, or paid subscriptions.
- Visitor analytics, tracking cookies, or third-party ad/tracker scripts on `score.ozanozdil.com` itself (matching `ozanozdil.com` ADR 0007 privacy ethos).

### Anti-Goals (Failure Conditions Even If It Works Technically)
- **Unfairly scoring WAF/CAPTCHA-blocked, opt-out, or hard paywall/login-wall sites as `0` / `F`.**
- **Double-counting mandatory legal cookie/consent banners (KVKK/GDPR) as stacked ad + interstitial penalties.**
- **Unreproducible or opaque scores.** Every scan must record `scoring_version`, `scan_region`, and raw numeric metrics so any site owner can inspect how the number was derived.
- **Cluttered UI.** A site grading cluttered sites must itself be extraordinarily calm, minimal, fast, and accessible — matching `ozanozdil.com`.
- **Exposed admin endpoints or unchecked public form spam.**
- **Runaway Cloudflare Browser Run billing.** Scans must be bounded by batch size, timeouts, and weekly Cron budgeting.

---

## 3. Constraints

- **Cloudflare account:** Existing `ozanozdil.com` account (`36c25faafc399d4703ba3c4cb162a0fe`), **Workers Paid**, **R2 Paid**, **Observability Paid**, **Teams Free (Cloudflare Access / Zero Trust)**.
- **DNS:** `score.ozanozdil.com` is currently unused (verified live via Cloudflare API).
- **Browser Run quota:** Workers Paid includes **10 hours/month** of Cloudflare Browser Run (formerly Browser Rendering), then **\$0.09/hour**.
  - *Budget check:* If 1 full site scan (Desktop + Mobile + Homepage + optional Content Page + 1 language-neutral OG render) takes ~20–40 seconds of browser time:
    - 100 sites × 1 weekly scan = 400 site-scans/month × ~30s = **~3.3 hours/month** (well inside the 10-hour included tier).
- **Workers runtime constraints:** No native Node binaries (e.g., `sharp` cannot run inside the deployed Worker). Screenshots must be produced by Browser Run (`webp`/`jpeg`), bounding boxes rendered as interactive SVG/HTML overlays, and language-neutral PNG OG cards rendered once via Browser Run at scan time and cached in R2.
- **Bot detection & regional variance:** Cloudflare Browser Run executes from Cloudflare's edge (nearest edge colo), which affects latency (`TTFB`/`LCP`), geo-targeted ads, and GDPR vs. KVKK consent banners, and some WAFs may challenge Cloudflare egress IPs. Record `scan_region` (colo/country) on every scan and gate scaling behind the calibration spike.
- **Design parity:** Must reuse `ozanozdil.com`'s stack and exact design language: **Astro 7 + Svelte 5 + Tailwind CSS 4 + `@astrojs/cloudflare`**, `Source Serif 4` + `JetBrainsMono Nerd Font`, neutral darkroom palette (`--canvas-bg: #f8f7f4 / #101113`, warm amber/rust accent `#a4471d / #f0a35e`), `light-dark()`, Display P3, View Transitions, Popover API, WCAG AA/AAA, and strict CSP (no `unsafe-inline` in `script-src`; sha256 hashes + nonce).

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
| --- | --- | --- | --- |
| **1. Single Worker + Cloudflare Browser Run + D1 + R2 + Cron (with calibration gate)** | Separate repo/Worker (`score-ozanozdil-com`) using `@cloudflare/puppeteer` or `@cloudflare/playwright` binding behind a clean `ScannerEngine` interface, D1 (`score-db`), R2 (`score-media`), Cron trigger, Zero Trust Access. | Zero extra servers/VPS; fits inside existing Workers Paid plan (10h/mo Browser Run included); single deployment pipeline. Con: Cloudflare egress IPs may trigger WAF challenges on some sites. | **Selected** — gated after the 25–30 seed calibration spike: if `blocked_waf > 30%`, evaluate swapping only `ScannerEngine` to Approach 2. |
| **2. Hybrid (UI on Worker + external VPS Docker Playwright & Lighthouse)** | Host web app on Cloudflare, run scans on a separate Linux server running vanilla Chromium + Lighthouse CLI. | Fewer WAF blocks with non-CF IPs, fixed scan region, and full Lighthouse JSON. Con: extra VPS cost, OS patching, TLS/auth plumbing, and another deployment surface. | Fallback if calibration spike exceeds 30% `blocked_waf` |
| **3. Lightweight HTTP + PageSpeed Insights API only** | No headless browser; rely on HTML parsing, HTTP headers, and PSI API. | Cheapest and fastest. Con: cannot detect rendered sticky side-gutter ads, fixed bottom banners, overlays, cookie walls, or capture red-box screenshot coordinates. | Rejected (fails core goal) |

---

## 5. Architecture & Cloudflare Resources

```text
Visitor / Admin ──► Cloudflare (score.ozanozdil.com/*)
                         │
                         ├──► /admin, /api/admin/* ──► Cloudflare Access JWT check
                         │                             (or ADMIN_API_KEY Bearer)
                         ▼
                  worker.ts (security filter, CSP, i18n, routing, rate limit)
                         │
     ┌───────────────────┼───────────────────────┬─────────────────────┐
     ▼                   ▼                       ▼                     ▼
  ASSETS            Astro SSR Pages         Public APIs           Media / Badges
  (dist/client)     (/, /s/[domain],        (/api/suggest,        (/media/* -> R2,
                     /metodoloji,            /api/appeal,          /og/[domain].png,
                     /itiraz, /admin)        /api/search)          /badge/[domain].svg)
                         │                       │
                         ▼                       ▼
                    D1: score-db           Turnstile verify
                         ▲                 + Rate Limiting
                         │
       Cron (staggered batches) / Manual Admin Trigger
                         │
                         ▼
           ScannerEngine interface (src/scanner/)
             ├─ Opt-out check (opt_out_domains + robots.txt OzanScoreBot)
             ├─ HTTP/Security Header Probe (fetch + SSRF guard)
             ├─ Browser Run (env.BROWSER, standard Chrome UA):
             │    ├─ Desktop 1440×900 capture + DOM/ad/perf probe
             │    ├─ Mobile  390×844  capture + DOM/ad/perf probe
             │    └─ Language-neutral OG Card PNG render (1200×630)
             └─ R2: score-media (latest screenshots + OG cards)
```

### Cloudflare Bindings (`wrangler.json`)

| Binding | Resource | Purpose |
| --- | --- | --- |
| `ASSETS` | `./dist/client` | Static assets (fonts, CSS, JS, icons); `run_worker_first` enabled |
| `DB` | D1 `score-db` | Sites, scans, history, suggestions, appeals, opt-outs, scan jobs, meta |
| `MEDIA` | R2 `score-media` | Latest WebP/JPEG screenshots (`scans/...`) and cached PNG OG cards (`og/...`) |
| `BROWSER` | Browser Run binding | Headless Chromium sessions for Desktop/Mobile probes and OG card PNG rendering |
| `API_SINIRI` | Rate Limiting (`60/60s`) | General public API protection |
| `FORM_SINIRI` | Rate Limiting (`5/60s`) | Suggestions and appeals submission limit |
| `CF_VERSION_METADATA` | Version metadata | Cache key invalidation across deploys |
| Secrets | `ADMIN_API_KEY`, `TURNSTILE_SECRET_KEY`, `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` | Admin auth & Turnstile verification (not committed to git) |
| Vars | `TURNSTILE_SITE_KEY`, `SITE_URL` (`https://score.ozanozdil.com`), `CONTACT_EMAIL` | Public config |

### Cron Execution Model
Workers have per-invocation wall-clock/CPU limits, so the weekly refresh **must not** scan 100 sites in one invocation.
- Schedule: staggered tick (e.g., hourly `17 * * * *`) checking queued `scan_jobs` or oldest `next_scan_at <= now` and processing **1–2 sites per run**, spreading 100 sites smoothly across 7 days.
- Admin manual scan triggers a single site (or enqueues a batch into `scan_jobs` processed via cron/background trigger with live status polling on `/admin`).

---

## 6. Data Model (`score-db` D1 Schema)

### Canonical Site Identity (`sites.domain`)
- Normalized lowercase **full hostname minus leading `www.`** (e.g., `memurlar.net`, `news.ycombinator.com`, `developer.mozilla.org`, `bbc.com`). Does **not** collapse subdomains to `eTLD+1`.
- Localized path variants (such as Turkish news inside `bbc.com`) can be attached as `sample_url` on the parent hostname record (e.g., `bbc.com`), keeping route slugs cleanly 1:1 (`/s/[domain]`, `/og/[domain].png`, `/badge/[domain].svg`).

### `sites`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | INTEGER PK | Auto-increment |
| `domain` | TEXT UNIQUE NOT NULL | Full lowercase hostname without `www.` |
| `display_name` | TEXT NOT NULL | Friendly label (e.g. `Memurlar.net`) |
| `category` | TEXT NOT NULL | Enum: `news`, `ecommerce`, `gov`, `tech`, `finance`, `media`, `education`, `other` |
| `country` | TEXT NOT NULL | ISO 3166-1 alpha-2 (`TR`, `GB`, `US`, …) or `GL` (global) |
| `homepage_url` | TEXT NOT NULL | Canonical HTTPS/HTTP URL to scan |
| `sample_url` | TEXT NULL | Optional sample article/content URL |
| `is_published` | INTEGER NOT NULL DEFAULT 1 | `1` = visible in public catalog |
| `is_featured_top100` | INTEGER NOT NULL DEFAULT 1 | Allows holding a site during calibration |
| `status` | TEXT NOT NULL DEFAULT 'pending' | `pending`, `active`, `stale`, `blocked_waf`, `blocked_robots`, `paywall`, `error`, `paused`, `removed` |
| `consecutive_failures` | INTEGER NOT NULL DEFAULT 0 | Grace counter before moving `active` → `stale` → `blocked_waf`/`error` |
| `sample_consecutive_failures` | INTEGER NOT NULL DEFAULT 0 | Grace counter for `sample_url` failures (holds last valid `sample_score` up to 2 failures) |
| `overall_score` | REAL NULL | Cached composite score (0–100) for leaderboard sorting |
| `grade` | TEXT NULL | `A+`, `A`, `B`, `C`, `D`, `F`, or NULL |
| `score_delta` | REAL NULL | Delta vs previous valid scan **within the same `scoring_version`** |
| `scoring_version` | TEXT NULL | Rubric version that produced the current `overall_score` |
| `has_sample_page` | INTEGER NOT NULL DEFAULT 0 | `1` if a valid sample page score contributes to `overall_score` |
| `has_paywall` | INTEGER NOT NULL DEFAULT 0 | `1` if a hard paywall or login wall was detected (neutral badge) |
| `score_ads` | REAL NULL | Sub-score (0–100) |
| `score_security` | REAL NULL | Sub-score (0–100) |
| `score_perf` | REAL NULL | Sub-score (0–100) |
| `score_layout` | REAL NULL | Sub-score (0–100) |
| `last_scanned_at` | TEXT NULL | ISO 8601 UTC timestamp |
| `next_scan_at` | TEXT NULL | ISO 8601 UTC timestamp (+7 days after scan) |
| `scan_region` | TEXT NULL | Observed egress colo/country (e.g., `FRA / DE` or `IST / TR`) |
| `og_image_key` | TEXT NULL | R2 key for cached language-neutral `1200×630` PNG card |
| `created_at` | TEXT NOT NULL | ISO 8601 UTC |
| `updated_at` | TEXT NOT NULL | ISO 8601 UTC |

Indexes: `(is_published, status, overall_score DESC)`, `(category, country)`, `(next_scan_at)`.

### `scans`
Each row represents **one `page_kind` (`home` | `sample`) + one `viewport` (`desktop` | `mobile`)** inside a grouped `scan_group_id`.
- `id`, `site_id` (FK ON DELETE CASCADE), `scan_group_id`, `page_kind`, `viewport`, `target_url`, `final_url`, `http_status`, `outcome` (`ok`, `blocked_waf`, `blocked_robots`, `paywall`, `login_wall`, `timeout`, `error`), `error_reason`, `scoring_version`, `scan_region`, `total_score`, `score_ads`, `score_security`, `score_perf`, `score_layout`, `metrics_json` (version-stable raw metrics enabling pure re-scoring), `annotations_json` (`[{ x, y, w, h, kind, label_key, detail }]`), `screenshot_key`, `scanned_at`.

### `score_history`
- `id`, `site_id`, `scan_group_id`, `overall_score`, `score_ads`, `score_security`, `score_perf`, `score_layout`, `scoring_version`, `scanned_at`.

### `opt_out_domains` (Permanent Removal Denylist)
- `domain` (TEXT PK), `reason` (`owner_request` | `legal` | `abuse`), `appeal_id` (NULLABLE FK), `created_at`.
- Checked before `/api/suggest`, admin inserts, manual scans, and Cron ticks so a removed domain is never silently re-added or re-scanned.

### `scan_jobs`
- `id`, `site_id`, `requested_by` (`admin` | `cron` | `appeal`), `state` (`queued` | `running` | `done` | `failed`), `attempts`, `last_error`, `created_at`, `started_at`, `finished_at`.

### `suggestions` (Public "Tarama Öner" queue)
- `id`, `url`, `domain`, `category_hint`, `note`, `ip_hash` (salted SHA-256, never raw IP), `state` (`pending` | `approved` | `rejected` | `duplicate` | `opted_out`), `created_at`, `reviewed_at`.

### `appeals` (Public `/itiraz` queue)
- `id`, `domain`, `kind` (`rescan` | `correction` | `removal` | `other`), `contact_email` (nullable, cleared after resolution window), `message`, `ip_hash`, `state` (`open` | `resolved` | `dismissed`), `admin_note`, `created_at`, `resolved_at`.

### `meta`
- Key-value table (`key`, `value`) for `schema_version`, `last_cron_at`, `calibration_summary`.

---

## 7. Scanning Engine (`src/scanner/`)

Implemented behind a clean `ScannerEngine` interface (`scanPage(url, viewport): Promise<RawPageProbe>`) so swapping Browser Run for an external Playwright service (Approach 2) later requires zero changes to scoring, DB, or UI code.

### Step 1: Opt-out, URL Validation & SSRF Guard (`src/scanner/ssrf.ts`)
- Reject immediately if hostname matches `opt_out_domains`.
- Allow only `http:` and `https:` schemes and default ports (`80`, `443`); reject credentials (`user:pass@host`).
- Reject `localhost`, `*.local`, `*.internal`, private/loopback/link-local/multicast/reserved IPv4/IPv6 ranges (`169.254.169.254`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `::1`, `fc00::/7`, `fe80::/10`).
- Cap redirect hops (max 5) and re-validate every redirect target's hostname/scheme.
- **`robots.txt` opt-out check:** Fetch `<origin>/robots.txt` (timeout 5s) before launching Browser Run. Respect explicit `User-agent: OzanScoreBot` `Disallow` rules matching the target path (returning `outcome = 'blocked_robots'`). Do **not** skip sites solely for a generic `User-agent: *` crawl restriction unless they explicitly block `OzanScoreBot`.

### Step 2: Realistic User-Agent & HTTP/Security Header Probe
- **User-Agent:** Send a **standard, up-to-date desktop/mobile Chrome User-Agent** during HTTP probing and Browser Run sessions so ad networks render real ads and overlays instead of serving stripped bot-safe pages (transparently disclosed on `/metodoloji`, with explicit `OzanScoreBot` `robots.txt` opt-out honored).
- Record HTTPS redirect enforcement (`http://` → `https://`) and headers: `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options` (or CSP `frame-ancestors`), `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`.

### Step 3: Browser Run Capture (Desktop `1440×900` + Mobile `390×844`)
Per viewport:
1. Fresh isolated context (`deviceScaleFactor: 1`; `isMobile: true, hasTouch: true` for mobile). Record observed edge colo/region (`cf-ray` header on self-probe or Worker `request.cf.colo`).
2. Track network requests/responses: total bytes, request count, 3rd-party domains, known ad/tracker domain matches (`src/scanner/blocklists.ts`), mixed content, autoplay video elements, initial-load cookies.
3. Navigate (`waitUntil: 'domcontentloaded'` + settle wait up to ~4s after `load`, bounded by 20s timeout).
4. **WAF / Bot-challenge detector:** Check status (`403`/`429`/`503`), title, and DOM markers (`cf-challenge`, `challenge-platform`, `cf-turnstile`, `g-recaptcha`, `h-captcha`, "Just a moment...", "Checking your browser", PerimeterX/DataDome/Akamai). If matched → `outcome = 'blocked_waf'`, skip scoring, do not publish a challenge screenshot.
5. **Paywall & Login-wall detector:** Detect hard paywall / subscription gates and login/app walls blocking primary content (e.g., JSON-LD `isAccessibleForFree: false`, well-known paywall containers like `tp-modal`/`piano`/subscriber gate text, login-required overlays occupying > 50% of viewport with minimal visible article text). Flag `outcome = 'paywall'` or `'login_wall'` with `has_paywall = 1` so UI displays a neutral badge separately from ad intrusion!
6. **Performance timing capture:** TTFB, FCP, LCP (best-effort observed), CLS, DOM node count, script count, total transfer size.
7. **DOM geometry & visual intrusion probe (`page.evaluate`):**
   - Collect visible `position: fixed` / `position: sticky` elements (excluding compact top nav bars under `80px` desktop / `64px` mobile without ad markers).
   - **Strict separation of cookie/consent banners:** Identify CMP/KVKK/GDPR consent dialogs (`OneTrust`, `Cookiebot`, `Didomi`, `Quantcast`, keyword matches `çerez`/`cookie`/`consent`/`kvkk`/`gdpr`/`gizlilik`). **Exclude** them from the ad/interstitial coverage union so they are never double-counted as stacked ad + interstitial penalties; instead evaluate them strictly under the dedicated Cookie/Consent rule (presence of equally prominent "Reject / Reddet" button, dismissibility, non-deceptive layout).
   - Compute **union viewport coverage %** of remaining ads, sticky banners, side-gutter/skin ads, and non-consent overlays.
   - Detect side-gutter / skin ads flanking centered content (matching `memurlar.net`), bottom/top sticky banners, non-consent interstitial modals, ad iframes/slots (`data-ad*`, `adsbygoogle`, `taboola`, `outbrain`), and auto-playing videos.
   - Sample layout/a11y basics: horizontal overflow (`scrollWidth > innerWidth + 2`), viewport meta, `html[lang]`, image `alt` ratio, base font size, rough body text contrast ratio, mobile tap targets (`< 24px`), readable-text-to-ad ratio.
   - Return `annotations[]` (`{ x, y, w, h, kind: 'ad' | 'sticky' | 'popup' | 'cookie' | 'autoplay', label_key }`).
8. **Screenshot capture:** Viewport-only (`fullPage: false`) compressed WebP (or JPEG fallback if unsupported in Browser Run), targeting ≤ 200–300 KB. Store clean capture in R2 `score-media`; render interactive toggleable **red bounding-box SVG/HTML overlays** on top in the report UI (localized EN/TR labels, zero native image library required).

### Step 4: Language-Neutral Dynamic OG Card PNG
After completing a site's scan group, reuse the Browser Run session to render a minimal self-contained `1200×630` HTML card using short language-neutral labels (`score.ozanozdil.com` · domain · score ring & grade · `ADS` / `SEC` / `SPD` / `UX` bars · ISO date `YYYY-MM-DD`) and store it in R2 (`og/<domain>-<hash>.png`). This produces crisp PNG previews on X/WhatsApp/LinkedIn at **1×** Browser Run cost (not 2× per locale).

### Step 5: Screenshot Retention & Removal
- Keep screenshots only for the **latest valid scan** per `(site_id, page_kind, viewport)`; delete superseded R2 objects after persisting the new one.
- When admin sets `status = 'removed'`: immediately delete all R2 screenshots and OG card for the site, add domain to `opt_out_domains`, and return a clean `noindex` tombstone page ("Removed at site owner's request / Site sahibinin talebiyle kaldırıldı") on `/s/[domain]` and neutral/410 responses on `/og/` and `/badge/`.

---

## 8. Scoring Rubric (`scoring_version = "1.0.0"`)

Pure deterministic module (`src/scoring/rubric.ts`) taking `metrics_json` and returning category scores + itemized penalty list. Unit-tested in `tests/scoring.test.mjs`.

### Weights
- **Ads, Pop-ups & Reading Comfort:** `0.40`
- **Security & Privacy:** `0.25`
- **Speed & Performance:** `0.20`
- **Layout, Mobile & Accessibility:** `0.15`

### Category Sub-Metrics & Indicative Penalty Caps
1. **Ads, Pop-ups & Reading Comfort (40%)**
   - Above-the-fold union viewport coverage by **non-consent** ads, sticky banners, and overlays (0% → 0; scales steeply to −45 pts at ≥ 35%).
   - Non-consent interstitial / full-screen modal blocking initial reading (−25 pts).
   - Side-gutter / skin ad strips flanking content (−15 pts).
   - Ad iframe / container count (capped −20 pts).
   - Known ad network / RTB scripts & requests count (capped −15 pts).
   - **Cookie/consent banner (isolated rule, no double-counting):** Small/dismissible with visible equal-prominence "Reject / Reddet" button (0 to −2 pts); oversized/blocking or missing "Reject" / dark pattern (−12 pts).
   - Auto-playing video without user gesture (−10 pts).
   - Excessive sticky header/footer eating > 18% vertical viewport height (−10 pts).
   - *Hard paywalls / login walls:* Flagged neutrally (`has_paywall = 1`) with badge on the report and **not** penalized as ad clutter. If a hard gate prevents measuring underlying content/ads completely, mark the page `paywall` / `login_wall` and exclude from Top 100 ad-score ranking (still shown with neutral badge).
2. **Security & Privacy (25%)**
   - No HTTPS or fails HTTP → HTTPS redirect (−40 pts).
   - Mixed content resources (−15 pts).
   - Missing security headers: HSTS (−10), CSP (−10), `X-Content-Type-Options` (−5), `X-Frame-Options` / `frame-ancestors` (−5), `Referrer-Policy` (−4), `Permissions-Policy` (−4).
   - Third-party tracker domains (capped −20 pts).
   - Cookies dropped before user interaction (capped −10 pts).
3. **Speed & Performance (20%)**
   - LCP: ≤ 2.5s (0), 2.5–4s (scaled to −15), > 4s (scaled to −30).
   - CLS: ≤ 0.1 (0), 0.1–0.25 (scaled to −10), > 0.25 (scaled to −20).
   - TTFB: ≤ 0.8s (0), > 0.8s (scaled to −15).
   - Total transfer size: ≤ 1.5 MB (0), scaled up to −20 at ≥ 8 MB.
   - Request count: ≤ 50 (0), scaled up to −15 at ≥ 180.
   - DOM node count: ≤ 1500 (0), scaled up to −10 at ≥ 4000.
4. **Layout, Mobile & Accessibility (15%)**
   - Horizontal overflow on viewport (−25 pts).
   - Missing mobile viewport meta tag (−20 pts).
   - Missing `html[lang]` (−8 pts).
   - Images missing `alt` attribute (scaled to −12 pts).
   - Tiny base font size (`< 14px`, −15 pts) or poor body text contrast ratio (`< 4.5:1`, up to −20 pts).
   - Undersized interactive tap targets on mobile (`< 24px`, capped −15 pts).
   - Low readable-content-to-ad visual ratio (capped −15 pts).

### Aggregation & Continuity Rules
- **Viewport score:** `0.40 * ads + 0.25 * security + 0.20 * perf + 0.15 * layout`, clamped `[0, 100]`.
- **Desktop + Mobile:** Equal average `(desktop + mobile) / 2` when both are `ok`.
- **Homepage + Sample Content Page:** When `sample_url` is set and valid, `overall_score = (home_score + sample_score) / 2` (`has_sample_page = 1` badge). If `sample_url` fails transiently, hold the previous valid `sample_score` for up to **2 consecutive failures** (`sample_consecutive_failures <= 2`) and alert in `/admin`; do not silently cause artificial jumps by dropping back to `home_score`.
- **Transient failure grace period:** If a previously `active` site hits `blocked_waf` / `timeout` / `error` / single-viewport failure, retain its last valid score marked `stale` for up to **2 consecutive failures**. On the 3rd consecutive failure, transition to `blocked_waf` or `error` and remove from Top 100 ranking.
- **Rubric version bumps:** `score_delta` (`▲/▼`) compares strictly within the same `scoring_version` (resetting to `null` across version changes), and sparklines render a subtle vertical tick marking any version change. Because `metrics_json` is version-stable and `rubric.ts` is pure, historical re-scoring can also be run manually when calibrating.
- **Letter Grades:** `A+` (95–100), `A` (85–94), `B` (70–84), `C` (55–69), `D` (40–54), `F` (0–39).

### Calibration Spike Gate
Run the initial **25–30 seed sites** (clean benchmarks `gov.uk`, `wikipedia.org`, `news.ycombinator.com`, `ozanozdil.com`, `example.com` vs. cluttered portals like `memurlar.net`) before scaling to 100:
- Verify clean benchmarks land in `A` / `A+` and heavily ad-cluttered portals land in `D` / `F`.
- Measure the **`blocked_waf` ratio** on the seed set.
  - **≤ 30%:** Stay on Approach 1 (Cloudflare Browser Run) and expand to 100 sites.
  - **> 30%:** Pause scaling and evaluate migrating `ScannerEngine` to Approach 2 (external VPS Playwright).

---

## 9. Public Risks, Security & Legal Mitigations

### Active in v1
- **Defamation / "biased score" claims:** Objective automated metrics, open-source repo & `/metodoloji`, timestamped evidence, `scan_region` disclosure, zero editorial opinions, and `/itiraz` workflow.
- **Screenshot copyright & right to opt out:** Compact above-the-fold WebP/JPEG captures for technical critique/analysis; only latest capture retained; explicit `OzanScoreBot` `robots.txt` opt-out honored; `/itiraz` removal permanently deletes R2 screenshots/OG card, shows a clean `noindex` tombstone, and adds the domain to `opt_out_domains`.
- **Form spam:** Cloudflare Turnstile server-side verification + `FORM_SINIRI` rate limiting (5/min/IP).
- **Privacy / KVKK:** Zero visitor analytics/cookies on `score.ozanozdil.com`; form submitter IPs stored only as salted SHA-256 `ip_hash`; appeal emails cleared on resolution or retention expiry.
- **Admin protection:** Cloudflare Access JWT validation (issuer, audience, JWKS signature) on `/admin` and `/api/admin/*`, plus timing-safe `ADMIN_API_KEY` header fallback for CLI/automation.
- **CSP & XSS:** Strict CSP matching `ozanozdil.com` (no `unsafe-inline` in `script-src`, sha256 + nonce); external URLs/titles/annotations always escaped.

### Prepared for v2 (Public On-Demand Scanning Deferred)
- SSRF guard already built from day 1.
- Adding public scanning later only needs: Turnstile + per-IP daily quota + 24h URL cache + concurrency cap + domain cooldown + malicious/NSFW blocklist + `noindex` on non-curated reports.

---

## 10. UI, Routes, i18n & Design Parity

### Design Language (Exact `ozanozdil.com` Parity)
- Stack: Astro 7 + Svelte 5 + Tailwind CSS 4 + `@astrojs/cloudflare`
- Fonts: `Source Serif 4` + `JetBrainsMono Nerd Font` (bundled in `public/fonts/`)
- Palette & Tokens: `--canvas-bg` (`#f8f7f4` / `#101113`), `--surface-bg` (`#ffffff` / `#16171a`), `--surface-subtle`, `--border-color`, `--text-title`, `--text-main`, `--text-muted`, `--accent-color` (`#a4471d` / `#f0a35e`), `light-dark()`, Display P3, View Transitions, Popover API, WCAG AA/AAA, zero-JS system theme fallback + `ThemeToggle.svelte`.
- Restrained darkroom-compatible grade hues (WCAG AA verified in both themes): subtle green (`A+`/`A`), muted blue/teal (`B`), warm amber (`C`), rust/orange (`D`), muted crimson (`F`), neutral gray (`N/A` for `blocked_waf` / `paywall` / `blocked_robots`).

### Bilingual i18n (EN / TR) & Caching
- Typed dictionary in `src/i18n/{en,tr}.ts`.
- Resolution: `?lang=en|tr` → `lang` preference cookie (set only on explicit toggle click) → `Accept-Language` (`tr*` → `tr`, else `en`).
- Edge/SSR cache keys include resolved locale (`en` | `tr`) and `CF_VERSION_METADATA` ID so switching languages never serves stale wrong-language HTML.
- `/metodoloji` and `/methodology` (plus `/itiraz` and `/appeal`) serve the same page in the requested default language for clean URL ergonomics.
- `/og/[domain].png` and `/badge/[domain].svg` are intentionally **language-neutral** (`score.ozanozdil.com`, score, grade, `ADS`/`SEC`/`SPD`/`UX`, ISO date) for universal sharing and 1× Browser Run cost.

### Routes & Non-`active` Visibility
| Route | Indexing | Purpose |
| --- | --- | --- |
| `/` | `index` | Calm hero + URL lookup/suggest bar + Top 100 leaderboard (`active` and `stale` sites with clear stale marker) + collapsible **"Unmeasured / Ölçülemedi"** footnote below table listing `blocked_waf`, `blocked_robots`, `paywall`, and `error` sites |
| `/s/[domain]` | `index` (`active` only) | Detailed site report (non-`active` states render a clean `noindex` neutral status/tombstone page; `removed` omits all screenshots/scores) |
| `/metodoloji`, `/methodology` | `index` | Open-source weights, formulas, cookie/paywall/WAF rules, Chrome UA + `robots.txt` opt-out disclosure, scan region note, GitHub repo link |
| `/itiraz`, `/appeal` | `noindex` | Turnstile-protected re-scan / correction / removal request form + `CONTACT_EMAIL` link |
| `/admin` | `noindex` + Auth | Add single/bulk URLs, edit metadata/`sample_url`/visibility, trigger re-scans, view job queue & calibration WAF ratio, triage Suggestions/Appeals, remove/opt-out domains |
| `/badge/[domain].svg` | — | Language-neutral cacheable SVG badge (shows neutral gray `N/A` for `blocked_waf`/`paywall`/`error`, `410`/empty for `removed`) |
| `/og/[domain].png` | — | Language-neutral `1200×630` PNG card from R2 (neutral card for unmeasured states, `410` for `removed`) |
| `/media/[...key]` | — | Serves R2 screenshots with safe caching headers (deleted on `removed`) |
| `/api/search` | — | Searches all non-`removed` sites (including `blocked_waf`/`pending` so users avoid duplicate suggestions and see status immediately) |
| `/api/suggest`, `/api/appeal` | — | POST (Turnstile + rate limit) → D1 (`opt_out_domains` checked on suggest) |
| `/api/admin/*` | Auth | Admin CRUD, scan triggers, job polling, suggestion/appeal triage |
| `/robots.txt`, `/sitemap.xml` | — | Sitemap lists only published `active` sites + core public routes |

---

## 11. Initial Seed / Calibration Set (25–30 Sites)

Seed file `data/seed-sites.json`:
- **TR News / Portals (stress tests for ads/pop-ups):** `memurlar.net`, `hurriyet.com.tr`, `milliyet.com.tr`, `sabah.com.tr`, `sozcu.com.tr`, `haberturk.com`, `ensonhaber.com`, `ntv.com.tr`, `trthaber.com`
- **TR E-Commerce & Services:** `hepsiburada.com`, `trendyol.com`, `n11.com`, `sahibinden.com`, `eksisozluk.com`
- **TR Gov / Civic:** `turkiye.gov.tr`, `tcmb.gov.tr`
- **Global Clean / Minimalist Benchmarks:** `gov.uk`, `wikipedia.org`, `news.ycombinator.com`, `ozanozdil.com`, `example.com`, `developer.mozilla.org`, `stripe.com`, `linear.app`
- **Global News / Heavy Media / Paywall Tests:** `bbc.com` (with Turkish article as optional `sample_url`), `theverge.com`, `nytimes.com`, `cnn.com`, `forbes.com`, `reddit.com`

---

## 12. Left to the Builder & Designer Calls

### Left to the Builder
- Exact Browser Run library: `@cloudflare/playwright` vs `@cloudflare/puppeteer` (whichever integrates cleanly with Astro 7 + Wrangler 4).
- Exact ad/tracker domain blocklist and CMP selector curation in `src/scanner/blocklists.ts`.
- Screenshot encoding choice (WebP vs JPEG) depending on Browser Run runtime support.
- GitHub Actions CI workflow (`.github/workflows/denetim.yml`) matching `ozanozdil.com`.
- D1 migration numbering and seed CLI script.
- Cloudflare Access policy setup (confirming allowed admin email in Zero Trust dashboard).

### Calls Made by Designer (Please Confirm During Review)
1. **Site identity key = full hostname minus `www.`** (preserves `news.ycombinator.com`, `developer.mozilla.org`; localized paths like Turkish BBC articles use `sample_url`).
2. **Language-neutral OG PNG card & SVG badge** (`ADS / SEC / SPD / UX`, ISO date) for universal sharing and 1× Browser Run cost per scan.
3. **Clean screenshot stored in R2 + interactive SVG/HTML red-box overlay** in the report page (toggleable, localized EN/TR labels, zero native image binary in Worker).
4. **Staggered Cron batches (1–2 sites per tick)** rather than scanning 100 sites in one Worker invocation.
5. **Grace periods & version isolation:** 2 consecutive transient failures before marking `stale` → `blocked_waf`/`error`; `score_delta` computed only within the same `scoring_version`; `sample_url` failures hold previous `sample_score` for 2 consecutive failures.
6. **Non-`active` visibility:** `blocked_waf`/`paywall`/`error` sites remain searchable (preventing duplicate suggestions), have `noindex` neutral pages, appear in a collapsible "Unmeasured" list below Top 100, and return neutral `N/A` badges.
7. **`robots.txt` distinction:** Explicit `User-agent: OzanScoreBot` `Disallow` rules are honored as opt-outs; generic `User-agent: *` crawl rules do not block single-page audit checks.
