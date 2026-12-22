# `score.ozanozdil.com` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and deploy `score.ozanozdil.com`, a bilingual (EN/TR), open-source web page quality grader and Top 100 leaderboard powered by Cloudflare Browser Run, D1, and R2, matching `ozanozdil.com`'s exact design language, culminating in a 25–30 site calibration spike.

**Architecture:** A standalone Cloudflare Worker (`score-ozanozdil-com`) running Astro 7 SSR + Svelte 5 + Tailwind CSS 4 serves public leaderboard/report pages, `/admin` (Cloudflare Access + `ADMIN_API_KEY`), Turnstile-protected `/api/suggest` and `/api/appeal`, language-neutral `/badge/[domain].svg` and `/og/[domain].png`, and R2 screenshots. A decoupled `ScannerEngine` interface backed by Cloudflare Browser Run captures Desktop (`1440×900`) and Mobile (`390×844`) views on staggered Cron ticks and manual admin triggers, feeding a pure deterministic scoring rubric (`scoring_version = "1.0.0"`).

**Tech Stack:** Node.js `>= 22`, TypeScript `^6.0`, Astro `^7.4`, Svelte `^5.58`, Tailwind CSS `^4.3`, `@astrojs/cloudflare` `^14.4`, Wrangler `^4.165`, Cloudflare D1, R2, Browser Run (`@cloudflare/playwright` or `@cloudflare/puppeteer`), Rate Limiting, Turnstile, Cloudflare Access (Zero Trust), Node built-in test runner (`node --experimental-strip-types --test`).

**Spec:** `docs/superpowers/specs/2026-12-22-score-ozanozdil-design.md` (currently staged at [score_ozanozdil_design.md](file:///home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/ce3f9956-d1ba-4a95-9d75-9e3210b46351/score_ozanozdil_design.md); moved into repo in Task 1).

## Global Constraints

- Domain: `https://score.ozanozdil.com` (public GitHub repo: `ozdil/score.ozanozdil.com`).
- Cloudflare Account ID: `36c25faafc399d4703ba3c4cb162a0fe` (Workers Paid, R2 Paid, Teams Free).
- Zero visitor analytics, tracking cookies, or third-party ad/tracker scripts on `score.ozanozdil.com` (matches `ozanozdil.com` ADR 0007).
- Strict CSP: no `'unsafe-inline'` in `script-src`; sha256 hashes (`scripts/csp-ozetleri.mjs`) + per-request nonce; `challenges.cloudflare.com` permitted only for Turnstile.
- Exact `ozanozdil.com` visual parity: `Source Serif 4` + `JetBrainsMono Nerd Font`, `--canvas-bg: light-dark(#f8f7f4, #101113)`, `--accent-color: light-dark(#a4471d, #f0a35e)`, WCAG AA/AAA, zero-JS system theme fallback + `ThemeToggle.svelte`.
- No native Node binaries (e.g., `sharp`) in the Worker bundle.
- `sites.domain` = normalized lowercase full hostname minus leading `www.` (never collapse subdomains to `eTLD+1`).
- Scoring weights verbatim: Ads/Pop-ups/Reading Comfort `0.40`, Security & Privacy `0.25`, Speed & Performance `0.20`, Layout/Mobile/Accessibility `0.15`; grades: `A+` (95–100), `A` (85–94), `B` (70–84), `C` (55–69), `D` (40–54), `F` (0–39).
- Browser Run sends a standard Chrome User-Agent; `/robots.txt` check honors explicit `User-agent: OzanScoreBot` `Disallow` rules (ignoring generic `User-agent: *`).
- Calibration gate: if `blocked_waf > 30%` on the 25–30 seed sites, pause scaling to 100 and evaluate switching `ScannerEngine` to Approach 2 (VPS Playwright).
- Never print, echo, or commit secrets (`$cloudflare`, `ADMIN_API_KEY`, `TURNSTILE_SECRET_KEY`, `ACCESS_AUD`).

## Review Focus

1. Overlapping `fixed`/`sticky` elements (e.g., side gutter + bottom banner intersecting in a corner) double-counting above-the-fold coverage past 100% → exact union-area calculation tests in Task 6 (`geometry.ts`).
2. URL/hostname variants (`https://WWW.Memurlar.NET:443/?utm_source=x`, `http://memurlar.net./`, trailing dots, uppercase) producing duplicate `sites` rows or mismatched `/s/[domain]` slugs → canonicalization tests in Task 2.
3. Redirect-chain SSRF bypasses (`302` to `http://169.254.169.254/` or IPv4-mapped IPv6 `http://[::ffff:127.0.0.1]/`) → redirect & IPv6 tests in Task 2.
4. Unescaped scraped `<title>`, ad slot IDs, or annotation strings injecting XSS/XML breaks in `/s/[domain]` or `/badge/[domain].svg` → escaping tests in Task 7 and Task 10.
5. Mandatory KVKK/GDPR cookie consent banner with a visible equal-prominence "Reject / Reddet" button misclassified as a non-consent interstitial and double-penalized (`−45` + `−25` + `−12`) → isolation tests in Task 3 and Task 6.

---

## File Map

```text
ozdil/score.ozanozdil.com/
├─ astro.config.mjs, svelte.config.js, tsconfig.json, wrangler.json, package.json
├─ worker.ts                         # Request pipeline, security filter, CSP, i18n, Cron
├─ migrations/0001_init.sql          # D1 schema (sites, scans, score_history, opt_out_domains, scan_jobs, suggestions, appeals, meta)
├─ data/seed-sites.json              # 25–30 calibration sites (memurlar.net included)
├─ public/fonts/                     # Copied from ozanozdil.com
├─ scripts/
│  ├─ csp-ozetleri.mjs               # Build-time script SHA-256 hashes (copied/adapted)
│  ├─ csp-derleme-denetimi.mjs       # Build-time CSP audit
│  └─ seed.mjs                       # CLI loader calling /api/admin/sites/bulk
├─ src/
│  ├─ styles/global.css              # Copied from ozanozdil.com + grade color tokens
│  ├─ i18n/{en,tr,index}.ts          # Typed EN/TR dictionary & locale resolver
│  ├─ scoring/{types,rubric}.ts      # Pure scoring engine (scoring_version = "1.0.0")
│  ├─ scanner/
│  │  ├─ url.ts                      # Canonicalization & domain key
│  │  ├─ ssrf.ts                     # Scheme/port/IPv4/IPv6/redirect guard
│  │  ├─ robots.ts                   # Explicit OzanScoreBot robots.txt parser
│  │  ├─ blocklists.ts               # Ad/tracker domains & CMP selectors
│  │  ├─ geometry.ts                 # Exact union-area rect calculation & gutter detection
│  │  ├─ detectors.ts                # WAF, paywall/login-wall & CMP dark-pattern classifiers
│  │  ├─ probe-script.ts             # Browser-context DOM/perf probe builder
│  │  ├─ og-card.ts                  # Language-neutral 1200×630 HTML template (escaped)
│  │  ├─ engine.ts                   # ScannerEngine interface + HTTP header probe
│  │  ├─ browser-run.ts              # Cloudflare Browser Run implementation
│  │  └─ orchestrator.ts             # Full site scan group, R2 cleanup & grace state machine
│  ├─ lib/{types,db,grace}.ts        # D1 repository & pure consecutive-failure transitions
│  ├─ worker/{auth,turnstile,csp,badges,api-public,api-admin}.ts
│  ├─ layouts/BaseLayout.astro       # Exact ozanozdil.com shell adapted for EN/TR & Turnstile
│  ├─ components/{Header,Footer,SayfaBasi}.astro
│  ├─ components/svelte/{ThemeToggle,Leaderboard,LookupBar,AnnotatedShot,Sparkline,AdminConsole}.svelte
│  └─ pages/{index,metodoloji,methodology,itiraz,appeal,admin,s/[domain]}.astro
└─ tests/                            # Node test runner suites
```

---

### Task 1: Repository Scaffold, Design Assets & D1 Schema

**Files:**
- Create: GitHub repo `ozdil/score.ozanozdil.com` (public), cloned at `/home/antigravity/ozdil/score.ozanozdil.com`
- Create: `docs/superpowers/specs/2026-12-22-score-ozanozdil-design.md`, `docs/superpowers/plans/2026-12-22-score-ozanozdil.md`
- Create: `package.json`, `astro.config.mjs`, `svelte.config.js`, `tsconfig.json`, `wrangler.json`, `.gitignore`, `.node-version`, `README.md`, `LICENSE` (MIT)
- Create: `migrations/0001_init.sql`
- Create: `.github/workflows/denetim.yml`
- Copy from `/home/antigravity/ozdil/ozanozdil.com`: `public/fonts/`, `src/styles/global.css` (append darkroom-safe grade tokens), `src/components/svelte/ThemeToggle.svelte`

**Interfaces:**
- Produces: D1 tables `sites`, `scans`, `score_history`, `opt_out_domains`, `scan_jobs`, `suggestions`, `appeals`, `meta` with all columns & indexes from Spec §6; `wrangler.json` bindings `ASSETS`, `DB`, `MEDIA`, `BROWSER`, `API_SINIRI` (`60/60s`), `FORM_SINIRI` (`5/60s`), `CF_VERSION_METADATA`, cron `["17 * * * *"]`.

- [ ] **Step 1: Create public GitHub repo `ozdil/score.ozanozdil.com` via `create_github_repository` (Wait: verify workspace cloning or clone into `/home/antigravity/ozdil/score.ozanozdil.com`) and copy spec + plan into `docs/superpowers/`**
- [ ] **Step 2: Scaffold config files matching `ozanozdil.com` (`astro.config.mjs` with `adapter: cloudflare({ imageService: 'passthrough', prerenderEnvironment: 'node' })`, `session: false`, `assetsInlineLimit` disabling JS inline for strict CSP; `wrangler.json` with `compatibility_flags: ["nodejs_compat"]`, `score-db`, `score-media`, `browser: { binding: "BROWSER" }`, cron `17 * * * *`, placeholder `database_id` replaced in Task 11)**
- [ ] **Step 3: Copy `public/fonts/`, `src/styles/global.css` (adding `--grade-a`, `--grade-b`, `--grade-c`, `--grade-d`, `--grade-f`, `--grade-na` with `light-dark()` WCAG AA contrast), and `src/components/svelte/ThemeToggle.svelte`**
- [ ] **Step 4: Write `migrations/0001_init.sql` matching every table, enum check, foreign key (`ON DELETE CASCADE`), and index in Spec §6**
- [ ] **Step 5: Install dependencies (`npm install`) — pin exact versions matching `ozanozdil.com` plus `@cloudflare/playwright` (or verify `@cloudflare/puppeteer` if Playwright conflicts with Astro 7 + Wrangler 4 bundling)**
- [ ] **Step 6: Verify SQL syntax using Node/SQLite (`python3 -c` executing `migrations/0001_init.sql` with `sqlite3` module and `PRAGMA foreign_keys=ON`) and verify `npx wrangler --version && node --version`**
- [ ] **Step 7: Write `.github/workflows/denetim.yml` running `npm run check && npm test` on push/PR**
- [ ] **Step 8: Commit initial scaffold**

```bash
git add . && git commit -m "chore: scaffold score.ozanozdil.com with Astro 7, design tokens, and D1 schema"
```

---

### Task 2: Canonical URL, SSRF Guard & `robots.txt` Opt-out

**Files:**
- Create: `src/scanner/url.ts`, `src/scanner/ssrf.ts`, `src/scanner/robots.ts`
- Test: `tests/url-ssrf-robots.test.mjs`

**Interfaces:**
- Produces:
  - `normalizeTargetUrl(input: string): { url: string; domain: string; origin: string }` (throws `InvalidUrlError` on non-http/https, credentials, non-80/443 port, invalid host; strips leading `www.`, trailing dot, default port, fragment; lowercases host; preserves subdomains like `news.ycombinator.com` and `developer.mozilla.org`).
  - `assertSafePublicUrl(rawUrl: string): URL` (blocks `localhost`, `*.local`, `*.internal`, IPv4 private/loopback/link-local/CGNAT/multicast/reserved including `169.254.169.254`, IPv6 `::1`, `fc00::/7`, `fe80::/10`, and IPv4-mapped IPv6 `::ffff:127.0.0.1` / `::ffff:169.254.169.254`).
  - `safeFetchWithRedirects(url: string, init: RequestInit, fetchImpl?: typeof fetch, maxHops?: number): Promise<{ response: Response; finalUrl: string; redirectChain: string[] }>` (re-validates every redirect target via `assertSafePublicUrl`; `maxHops = 5`; tracks `http:`→`https:` upgrade).
  - `isBlockedByRobotsTxt(robotsTxt: string, targetPath: string, botToken?: string): boolean` (default `botToken = 'OzanScoreBot'`; honors ONLY sections explicitly targeting `OzanScoreBot` case-insensitively; ignores generic `User-agent: *`; handles `Allow` vs `Disallow` longest-match and trailing `$` / `*` wildcards).

- [ ] **Step 1: Write failing tests in `tests/url-ssrf-robots.test.mjs`**
  - Test `normalizeTargetUrl('https://WWW.Memurlar.NET:443/?a=1#top')` → `domain === 'memurlar.net'`, `url === 'https://memurlar.net/?a=1'`
  - Test `normalizeTargetUrl('http://memurlar.net./')` → `domain === 'memurlar.net'`, `url === 'http://memurlar.net/'`
  - Test `normalizeTargetUrl('https://news.ycombinator.com')` → `domain === 'news.ycombinator.com'`
  - Test `normalizeTargetUrl('https://developer.mozilla.org/en-US/')` → `domain === 'developer.mozilla.org'`
  - Test rejection of `ftp://example.com`, `https://user:pass@example.com`, `https://example.com:8443/`
  - Test `assertSafePublicUrl` throws for `http://127.0.0.1/`, `http://169.254.169.254/latest/meta-data`, `http://10.0.0.1/`, `http://172.16.0.5/`, `http://192.168.1.1/`, `http://[::1]/`, `http://[::ffff:127.0.0.1]/`, `http://[::ffff:169.254.169.254]/`, `http://localhost/`, `http://service.internal/`
  - Test `safeFetchWithRedirects` rejects a `302` redirecting from `https://public.example` to `http://169.254.169.254/` and rejects chains > 5 hops
  - Test `isBlockedByRobotsTxt` returns `false` when only `User-agent: *\nDisallow: /` is present, returns `true` when `User-agent: OzanScoreBot\nDisallow: /` is present, returns `false` when `User-agent: OzanScoreBot\nDisallow: /private/` and path is `/`, and honors `Allow: /public` over `Disallow: /`
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test tests/url-ssrf-robots.test.mjs`
  Expected: FAIL (module not found)
- [ ] **Step 3: Implement `src/scanner/url.ts`, `src/scanner/ssrf.ts`, `src/scanner/robots.ts`**
- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test tests/url-ssrf-robots.test.mjs`
  Expected: PASS
- [ ] **Step 5: Commit**
  `git add src/scanner/url.ts src/scanner/ssrf.ts src/scanner/robots.ts tests/url-ssrf-robots.test.mjs && git commit -m "feat(scanner): add URL canonicalization, SSRF guard, and OzanScoreBot robots check"`

---

### Task 3: Scoring Rubric & Blocklists

**Files:**
- Create: `src/scoring/types.ts`, `src/scoring/rubric.ts`, `src/scanner/blocklists.ts`
- Test: `tests/scoring.test.mjs`

**Interfaces:**
- Produces:
  - `SCORING_VERSION = '1.0.0'`
  - `WEIGHTS = { ads: 0.40, security: 0.25, perf: 0.20, layout: 0.15 }`
  - Types: `RawPageMetrics`, `PenaltyItem`, `ScoreBreakdown`, `Grade` (`'A+' | 'A' | 'B' | 'C' | 'D' | 'F'`)
  - `scoreMetrics(metrics: RawPageMetrics): ScoreBreakdown` (pure function, clamps each sub-score and total to `[0, 100]`, rounds internal scores to 1 decimal)
  - `computeGrade(score: number): Grade`
  - `aggregateViewportScores(desktop: number | null, mobile: number | null): number | null` (50/50 when both non-null, else `null`)
  - `aggregateSiteScore(homeScore: number, sampleScore: number | null): { overallScore: number; hasSamplePage: boolean }`
  - `computeScoreDelta(currentScore: number, currentVersion: string, previous: { overall_score: number; scoring_version: string } | null): number | null` (returns `null` if `previous` missing or `previous.scoring_version !== currentVersion`)
  - `src/scanner/blocklists.ts`: curated `AD_DOMAINS`, `TRACKER_DOMAINS`, `CMP_SELECTORS`, `REJECT_KEYWORDS_EN`, `REJECT_KEYWORDS_TR`, `ACCEPT_KEYWORDS_EN`, `ACCEPT_KEYWORDS_TR`, `STANDARD_CHROME_UA_DESKTOP`, `STANDARD_CHROME_UA_MOBILE`.

- [ ] **Step 1: Write failing tests in `tests/scoring.test.mjs`**
  - Clean benchmark (`0%` coverage, HTTPS + all 6 headers, LCP 1.2s, CLS 0.01, TTFB 0.2s, 400 KB, 20 reqs, 400 DOM nodes, zero a11y issues) → `total >= 95`, `grade === 'A+'`
  - Heavy clutter benchmark (`memurlar.net` profile: 32% ad/sticky coverage, side gutters, 8 ad iframes, 14 ad scripts, dark-pattern cookie banner, 12 trackers, 18 cookies, 6 MB transfer, 160 reqs, missing CSP/HSTS) → `total < 40`, `grade === 'F'`
  - Isolated legal KVKK/GDPR cookie banner with visible equal-prominence Reject button and 0 ads → `ads >= 98` (penalty `<= 2`, NO coverage or interstitial stacking!)
  - Oversized/dark-pattern cookie banner without Reject button and 0 ads → `ads === 88` (`−12` only)
  - Missing HTTPS → `security` drops by at least `40`
  - `computeGrade` boundary checks: `95→A+`, `94.9→A`, `85→A`, `84.9→B`, `70→B`, `55→C`, `40→D`, `39.9→F`, `0→F`
  - `computeScoreDelta` returns `+4.5` when versions match, `null` when `scoring_version` differs (`'1.0.0'` vs `'1.1.0'`)
  - `aggregateSiteScore(80, 60)` → `{ overallScore: 70, hasSamplePage: true }`; `aggregateSiteScore(80, null)` → `{ overallScore: 80, hasSamplePage: false }`
  - `aggregateViewportScores(80, null)` → `null`
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test tests/scoring.test.mjs`
- [ ] **Step 3: Implement `src/scoring/types.ts`, `src/scoring/rubric.ts`, and `src/scanner/blocklists.ts` matching every penalty cap in Spec §8**
- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test tests/scoring.test.mjs`
- [ ] **Step 5: Commit**

---

### Task 4: D1 Data Layer, Failure Grace State Machine & Bilingual i18n

**Files:**
- Create: `src/lib/types.ts`, `src/lib/grace.ts`, `src/lib/db.ts`, `src/i18n/en.ts`, `src/i18n/tr.ts`, `src/i18n/index.ts`
- Test: `tests/grace-i18n.test.mjs`, `tests/db.test.mjs`

**Interfaces:**
- Produces:
  - `nextSiteFailureState(current: { status: SiteStatus; consecutiveFailures: number; hasValidScore: boolean }, outcome: 'ok' | 'blocked_waf' | 'blocked_robots' | 'paywall' | 'error' | 'timeout'): { status: SiteStatus; consecutiveFailures: number; keepScore: boolean }` (2 consecutive transient failures keep `status = 'stale'` and `keepScore = true` if `hasValidScore`; 3rd transitions to `blocked_waf`/`error` and `keepScore = false`; `blocked_robots` transitions immediately).
  - `nextSampleFailureState(currentFailures: number, outcome: ScanOutcome): { sampleFailures: number; holdPreviousSampleScore: boolean }` (holds up to 2 failures).
  - `src/lib/db.ts`: typed functions taking `D1Database`: `listLeaderboard(db, filters)`, `listUnmeasuredSites(db)`, `getSiteByDomain(db, domain)`, `getLatestScansForSite(db, siteId)`, `getScoreHistory(db, siteId)`, `searchSites(db, query)`, `upsertSite(db, input)`, `saveScanGroup(db, result)`, `markSiteRemoved(db, domain, reason, appealId?)`, `isOptedOut(db, domain)`, `enqueueScanJob(db, siteId, requestedBy)`, `claimNextQueuedJobs(db, limit)`, `finishScanJob(db, jobId, state, error?)`, `listDueSitesForCron(db, limit, nowIso)`, `createSuggestion(db, input)`, `createAppeal(db, input)`, `listSuggestions(db)`, `listAppeals(db)`, `updateSuggestionState(db, id, state)`, `resolveAppeal(db, id, state, note, clearEmail)`, `getAdminStats(db)` (includes `wafBlockRate`).
  - `src/i18n/index.ts`: `resolveLocale(url: URL, cookieHeader: string | null, acceptLanguage: string | null): 'en' | 'tr'`, `t(locale)` returning typed dictionary.

- [ ] **Step 1: Write failing tests in `tests/grace-i18n.test.mjs` and `tests/db.test.mjs` (using an in-memory D1 wrapper backed by `node:sqlite` or SQLite mock executing `migrations/0001_init.sql`)**
  - Test `nextSiteFailureState`: `active` + failure #1 → `stale` (`keepScore: true`), failure #2 → `stale` (`keepScore: true`), failure #3 → `blocked_waf` (`keepScore: false`), recovery `ok` → `active`, `consecutiveFailures: 0`
  - Test `nextSampleFailureState`: failure #1 & #2 hold previous sample score; failure #3 stops holding and alerts
  - Test `resolveLocale`: `?lang=tr` overrides cookie & header; cookie overrides `Accept-Language`; `Accept-Language: tr-TR,tr;q=0.9` → `'tr'`; `Accept-Language: fr-FR` → `'en'`
  - Test `db.ts`: `markSiteRemoved` adds domain to `opt_out_domains`, clears score/screenshot keys, sets `status = 'removed'`; `isOptedOut` returns `true`; `searchSites` excludes `removed` but includes `blocked_waf` & `pending`; `listLeaderboard` returns only `active` + `stale` published sites sorted by `overall_score DESC`
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement `src/lib/types.ts`, `src/lib/grace.ts`, `src/lib/db.ts`, `src/i18n/{en,tr,index}.ts`**
- [ ] **Step 4: Run tests to verify pass**
- [ ] **Step 5: Commit**

---

### Task 5: Auth (Cloudflare Access JWT + API Key), Turnstile, IP Hash & CSP

**Files:**
- Create: `src/worker/auth.ts`, `src/worker/turnstile.ts`, `src/worker/csp.ts`, `scripts/csp-ozetleri.mjs`, `scripts/csp-derleme-denetimi.mjs`
- Test: `tests/auth-turnstile-csp.test.mjs`

**Interfaces:**
- Produces:
  - `verifyAdminRequest(request: Request, env: AuthEnv, fetchImpl?: typeof fetch): Promise<{ ok: true; via: 'access' | 'api_key'; email?: string } | { ok: false; status: 401 | 403 }>` (checks `Authorization: Bearer <key>` with constant-time XOR compare against `ADMIN_API_KEY`; otherwise validates `Cf-Access-Jwt-Assertion` RS256 signature against `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` JWKS, checking `aud`, `iss`, `exp`, `nbf`).
  - `verifyTurnstileToken(token: string | null, remoteIp: string | null, secret: string, fetchImpl?: typeof fetch): Promise<boolean>`
  - `hashIpAddress(ip: string | null, salt: string): Promise<string>` (SHA-256 hex, returns `'unknown'` if null)
  - `yeniNonce(): string`, `cspBasligi(nonce: string, includeTurnstile?: boolean): string` (no `'unsafe-inline'` in `script-src`; when `includeTurnstile` is true adds `https://challenges.cloudflare.com` to `script-src`, `frame-src`, and `connect-src`).

- [ ] **Step 1: Write failing tests in `tests/auth-turnstile-csp.test.mjs`**
  - Generate an ephemeral RSA-2048 keypair via `crypto.subtle` in test to verify real RS256 Access JWT signature verification: valid JWT passes, expired JWT fails (`403`), wrong `aud` fails (`403`), tampered payload fails (`403`), valid `ADMIN_API_KEY` passes via `'api_key'`, wrong key returns `401`, missing both returns `401`
  - Test `verifyTurnstileToken`: empty token returns `false` without hitting network; `{ success: true }` returns `true`; `{ success: false }` returns `false`
  - Test `hashIpAddress` never contains raw IP and differs across salts
  - Test `cspBasligi` omits `'unsafe-inline'` from `script-src`, includes nonce, includes `challenges.cloudflare.com` only when `includeTurnstile === true`
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement `auth.ts`, `turnstile.ts`, `csp.ts`, and adapt `scripts/csp-ozetleri.mjs` + `scripts/csp-derleme-denetimi.mjs` from `ozanozdil.com`**
- [ ] **Step 4: Run tests to verify pass**
- [ ] **Step 5: Commit**

---

### Task 6: Scanner Geometry, Detectors, OG Template & Browser Run Engine

**Files:**
- Create: `src/scanner/geometry.ts`, `src/scanner/detectors.ts`, `src/scanner/probe-script.ts`, `src/scanner/og-card.ts`, `src/scanner/engine.ts`, `src/scanner/browser-run.ts`
- Test: `tests/scanner-logic.test.mjs`

**Interfaces:**
- Produces:
  - `computeUnionCoverageRatio(rects: Rect[], viewport: { width: number; height: number }): number` (exact sweep-line/coordinate-compression union clipped to `[0, width] × [0, height]` divided by viewport area — never exceeds `1.0`).
  - `detectSideGutters(candidates: FixedCandidate[], viewportWidth: number, viewportHeight: number): FixedCandidate[]`
  - `detectWafChallenge(input: { status: number; title: string; bodySnippet: string; hasChallengeDom: boolean }): string | null`
  - `detectPaywallOrLoginWall(input: { jsonLdAccessible: boolean | null; overlayCoverage: number; visibleWordCount: number; hasPaywallMarkers: boolean; hasLoginForm: boolean }): 'paywall' | 'login_wall' | null`
  - `classifyCookieBanner(input: { text: string; areaRatio: number; hasRejectButton: boolean; rejectProminenceOk: boolean; hasCloseButton: boolean; blocksScroll: boolean }): { isDarkPattern: boolean; penalty: number; reason: string }` (strictly excluded from ad union!).
  - `renderOgCardHtml(input: OgCardInput): string` (1200×630 HTML matching `ozanozdil.com` darkroom aesthetic; language-neutral `ADS` / `SEC` / `SPD` / `UX`, ISO date; all text HTML-escaped!).
  - `ScannerEngine` interface: `{ probeHttp(url: string): Promise<HttpSecurityProbe>; scanPage(url: string, viewport: ViewportKind): Promise<RawPageProbe>; renderOgPng(input: OgCardInput): Promise<Uint8Array> }`.
  - `createBrowserRunEngine(browserBinding: Fetcher, coloHint?: string): ScannerEngine` (uses `@cloudflare/playwright` or `@cloudflare/puppeteer`, standard Chrome UA, fresh context per viewport, WebP/JPEG fallback, extracts `annotations[]` in viewport coords, clean `fullPage: false` capture).

- [ ] **Step 1: Write failing tests in `tests/scanner-logic.test.mjs`**
  - Overlapping left gutter `(0, 0, 200, 900)` + bottom banner `(0, 750, 1440, 150)` on `1440×900` → exact union area `(200*900 + 1440*150 - 200*150) / (1440*900)` (no double-counting corner `200*150`!), and full-screen double layers cap at `1.0`
  - `detectSideGutters` catches dual left+right `160×600` fixed strips (`memurlar.net` layout), ignores narrow scrollbar/widgets
  - `detectWafChallenge` catches `status: 403` + `"Just a moment..."` + `cf-challenge`, returns `null` for a normal `200` page containing the word "challenge" in article text
  - `detectPaywallOrLoginWall` distinguishes `isAccessibleForFree: false` (`'paywall'`) and login modal covering >50% with low word count (`'login_wall'`)
  - `classifyCookieBanner` returns `penalty: 0..2, isDarkPattern: false` when visible equal-prominence `"Reddet"` / `"Reject"` exists; returns `penalty: 12, isDarkPattern: true` when missing or scroll-blocked
  - `renderOgCardHtml` escapes `<script>alert(1)</script>` in `domain` and `displayName` and includes `ADS`, `SEC`, `SPD`, `UX` (no Turkish/English prose sentences)
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement `geometry.ts`, `detectors.ts`, `probe-script.ts`, `og-card.ts`, `engine.ts`, and `browser-run.ts`**
- [ ] **Step 4: Run tests to verify pass**
- [ ] **Step 5: Commit**

---

### Task 7: Scan Orchestrator, SVG Badges, Media Serving & `worker.ts`

**Files:**
- Create: `src/scanner/orchestrator.ts`, `src/worker/badges.ts`, `src/worker/media.ts`, `worker.ts`
- Test: `tests/orchestrator-worker.test.mjs`

**Interfaces:**
- Produces:
  - `runSiteScan(site: SiteRow, deps: OrchestratorDeps): Promise<SiteScanSummary>` (checks `isOptedOut` → checks `robots.txt` for `OzanScoreBot` → HTTP probe → Desktop & Mobile Home (+ optional Sample) → scores via `scoreMetrics` + `grace.ts` → writes D1 `scans`, `score_history`, `sites` → renders & stores OG PNG in R2 → deletes superseded R2 screenshots/OG only after D1 write succeeds).
  - `runCronTick(env: Env, now?: Date): Promise<{ processed: number; results: SiteScanSummary[] }>` (claims up to 2 queued `scan_jobs` first, else up to 2 due `sites` by oldest `next_scan_at`).
  - `renderBadgeSvg(site: { domain: string; status: SiteStatus; overall_score: number | null; grade: Grade | null }): string` (pure deterministic XML-escaped SVG; neutral gray `N/A` for `blocked_waf`/`blocked_robots`/`paywall`/`error`/`pending`; `null` for `removed`).
  - `worker.ts`: default export `{ fetch, scheduled }` implementing security path filter (`..`, `%00`, `/wp-`, `/.env`), locale resolution & edge cache key (`locale + CF_VERSION_METADATA.id`), CSP + security headers (`X-Content-Type-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `Permissions-Policy`), `/badge/[domain].svg`, `/og/[domain].png`, `/media/[...key]`, `/robots.txt`, `/sitemap.xml`, API dispatch, and Astro SSR fallback.

- [ ] **Step 1: Write failing tests in `tests/orchestrator-worker.test.mjs`**
  - Mock `ScannerEngine`, D1, and R2:
    - Full happy-path scan saves 2 home scans (desktop + mobile) + 2 sample scans, computes combined score, uploads 4 screenshots + 1 OG card, deletes prior R2 keys
    - `blocked_waf` on previously `active` site transitions to `stale` (keeps score & does NOT delete previous valid screenshots) on attempt 1 & 2, transitions to `blocked_waf` on attempt 3
    - `opt_out_domains` hit skips scanning immediately without calling `ScannerEngine`
    - `robots.txt` `OzanScoreBot` disallow skips browser launch and sets `status = 'blocked_robots'`
    - `renderBadgeSvg` escapes `"` / `<` / `>` / `&` in domain, renders `N/A` for `blocked_waf`, returns `null` for `removed`
    - `worker.ts` returns `410` on `/og/<removed>.png` and `/badge/<removed>.svg`, `404` on `/../etc/passwd`, and sets strict CSP without `'unsafe-inline'` in `script-src`
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement `orchestrator.ts`, `badges.ts`, `media.ts`, and `worker.ts`**
- [ ] **Step 4: Run tests to verify pass**
- [ ] **Step 5: Commit**

---

### Task 8: Public & Admin APIs

**Files:**
- Create: `src/worker/api-public.ts`, `src/worker/api-admin.ts`
- Modify: `worker.ts` (wire API handlers)
- Test: `tests/api.test.mjs`

**Interfaces:**
- Produces:
  - Public (`API_SINIRI` / `FORM_SINIRI`):
    - `GET /api/search?q=<str>` → `{ results: SiteSummary[] }` (excludes `removed`)
    - `POST /api/suggest` → validates body size (≤ 8 KB), Turnstile, `normalizeTargetUrl`, `assertSafePublicUrl`, `isOptedOut` (returns `409 opted_out`), duplicate check (`409 exists`), stores hashed IP in `suggestions`
    - `POST /api/appeal` → validates body size (≤ 16 KB), Turnstile, `kind` enum, stores hashed IP in `appeals`
  - Admin (`verifyAdminRequest` required on every route):
    - `GET/POST /api/admin/sites`, `PATCH/DELETE /api/admin/sites/:id`, `POST /api/admin/sites/bulk`
    - `POST /api/admin/sites/:id/scan` (runs single scan inline or enqueues via `?mode=queue`)
    - `POST /api/admin/sites/:id/remove` (deletes R2 assets, inserts `opt_out_domains`, marks `removed`)
    - `GET /api/admin/jobs`, `GET /api/admin/stats`
    - `GET/PATCH /api/admin/suggestions/:id` (`approve` creates site + enqueues scan)
    - `GET/PATCH /api/admin/appeals/:id` (`resolve_remove` invokes full removal flow + clears email)

- [ ] **Step 1: Write failing tests in `tests/api.test.mjs`**
  - `/api/admin/*` rejects unauthenticated requests with `401`
  - `/api/suggest` rejects missing/invalid Turnstile with `403`, rate-limited call with `429`, SSRF URL `http://127.0.0.1` with `400`, opted-out domain with `409`
  - `/api/suggest` stores `ip_hash` (never raw IP)
  - `/api/admin/sites/:id/remove` deletes R2 keys, inserts into `opt_out_domains`, sets `status = 'removed'`
  - `/api/admin/suggestions/:id` approve inserts site and queues scan job
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement `api-public.ts`, `api-admin.ts`, and wire in `worker.ts`**
- [ ] **Step 4: Run tests to verify pass**
- [ ] **Step 5: Commit**

---

### Task 9: Shared Layout, Bilingual Shell, Homepage & Top 100 Leaderboard

**Files:**
- Create: `src/layouts/BaseLayout.astro`, `src/components/Header.astro`, `src/components/Footer.astro`, `src/components/SayfaBasi.astro`, `src/components/svelte/LookupBar.svelte`, `src/components/svelte/Leaderboard.svelte`, `src/pages/index.astro`

**Interfaces:**
- Consumes: `src/lib/db.ts` (`listLeaderboard`, `listUnmeasuredSites`), `src/i18n/index.ts` (`resolveLocale`, `t`), `src/styles/global.css`, `ThemeToggle.svelte`.
- Produces: `/` with calm darkroom hero, URL lookup/suggest bar (instant `/api/search` + native `<dialog>` suggest form with Turnstile), Top 100 table (high→low default, reverse sort toggle, category & country filters, `▲/▼` deltas, `sample_page` / `paywall` / `stale` badges), collapsible "Unmeasured / Ölçülemedi" section below, `Header.astro` with `Top 100` / `Methodology` / `EN|TR` toggle / `ThemeToggle`.

- [ ] **Step 1: Implement `BaseLayout.astro`, `Header.astro`, `Footer.astro`, `SayfaBasi.astro` matching `ozanozdil.com` structure, typography, Popover mobile menu, `light-dark()` tokens, and `hreflang` / Turnstile conditional loading**
- [ ] **Step 2: Implement `LookupBar.svelte` (live search + suggest `<dialog>` modal) and `Leaderboard.svelte` (client-side instant sort/filter over SSR-hydrated rows + URL query sync + collapsible Unmeasured footnote)**
- [ ] **Step 3: Implement `src/pages/index.astro` (`prerender = false`) reading `DB` and passing localized initial props**
- [ ] **Step 4: Verify `npm run check && npm run build && node scripts/csp-derleme-denetimi.mjs`**
  Expected: zero type errors, zero warnings, clean build, CSP audit passes (no inline JS or server module leaked to client bundle).
- [ ] **Step 5: Commit**

---

### Task 10: Report Page, Methodology, Appeal & Admin Console

**Files:**
- Create: `src/components/svelte/AnnotatedShot.svelte`, `src/components/svelte/Sparkline.svelte`, `src/components/svelte/AdminConsole.svelte`, `src/pages/s/[domain].astro`, `src/pages/metodoloji.astro`, `src/pages/methodology.astro`, `src/pages/itiraz.astro`, `src/pages/appeal.astro`, `src/pages/admin.astro`

**Interfaces:**
- Consumes: `getSiteByDomain`, `getLatestScansForSite`, `getScoreHistory`, `src/scoring/rubric.ts` (`WEIGHTS`, `SCORING_VERSION`), `/api/appeal`, `/api/admin/*`.
- Produces:
  - `/s/[domain]`: score ring + grade, `Homepage | Sample Page` tabs, `Desktop | Mobile` toggle, 4 sub-score bars with expandable penalty breakdowns, `scan_region` + timestamp, `AnnotatedShot.svelte` (interactive toggleable red bounding-box SVG overlay with localized hover/click labels — strictly escaped via Svelte text interpolation, never `{@html}`), `Sparkline.svelte` (marks `scoring_version` changes with subtle vertical tick), embeddable badge Markdown/HTML snippet copy button, `/itiraz?domain=<d>` link; neutral `noindex` state views for `blocked_waf`/`blocked_robots`/`paywall`/`error`/`removed`.
  - `/metodoloji` + `/methodology`: live-rendered weights/version/rubric thresholds, cookie/paywall/WAF rules, Chrome UA + `OzanScoreBot` `robots.txt` opt-out disclosure, scan region note, GitHub repo link.
  - `/itiraz` + `/appeal`: `noindex`, Turnstile-protected form (`rescan` / `correction` / `removal` / `other`) + `mailto:` link.
  - `/admin`: `noindex`, `AdminConsole.svelte` with WAF calibration ratio banner, add single/bulk URLs, edit metadata/`sample_url`/visibility, trigger re-scans, job queue status poller, suggestions & appeals triage with one-click remove/opt-out.

- [ ] **Step 1: Implement `AnnotatedShot.svelte` and `Sparkline.svelte` (safe declarative SVG/HTML, keyboard accessible, WCAG AA contrast)**
- [ ] **Step 2: Implement `src/pages/s/[domain].astro` handling `active`, `stale`, `blocked_waf`, `blocked_robots`, `paywall`, `error`, `pending`, and `removed` (`noindex` on all non-`active` states)**
- [ ] **Step 3: Implement `metodoloji.astro`, `methodology.astro`, `itiraz.astro`, `appeal.astro`**
- [ ] **Step 4: Implement `AdminConsole.svelte` and `admin.astro`**
- [ ] **Step 5: Run `npm run check && npm test && npm run build && node scripts/csp-derleme-denetimi.mjs`**
  Expected: ALL pass with zero errors/warnings.
- [ ] **Step 6: Commit**

---

### Task 11: Cloudflare Provisioning, Deploy & 25–30 Site Calibration Spike Gate

**Files:**
- Create: `data/seed-sites.json`, `scripts/seed.mjs`
- Modify: `wrangler.json` (real D1 `database_id`, route `score.ozanozdil.com/*`, Turnstile site key)

- [ ] **Step 1: Author `data/seed-sites.json` with the 25–30 Spec §11 sites (`memurlar.net`, TR news/ecom/gov + global clean/heavy/paywall benchmarks, optional `sample_url` for `bbc.com` Turkish article and `memurlar.net` sample article)**
- [ ] **Step 2: Create D1 `score-db` and R2 `score-media` via Cloudflare API / Wrangler, update `wrangler.json` with `database_id`, and apply `migrations/0001_init.sql --remote`**
- [ ] **Step 3: Generate `ADMIN_API_KEY` (random 32-byte base64url, stored as Worker secret without printing) and provision Turnstile widget for `score.ozanozdil.com` via Cloudflare API (or emit credential/instructions if API lacks Turnstile scope)**
- [ ] **Step 4: Set Cloudflare Worker route `score.ozanozdil.com/*` (or custom domain) and verify DNS; configure Cloudflare Access app protecting `score.ozanozdil.com/admin*` and `/api/admin/*` (confirm allowed admin email with Ozan if needed)**
- [ ] **Step 5: Deploy via `npx wrangler deploy`, push `ozdil/score.ozanozdil.com` `main` branch**
- [ ] **Step 6: Run `scripts/seed.mjs` against `/api/admin/sites/bulk` and execute the 25–30 site calibration spike (in small batches watching Browser Run duration & errors)**
- [ ] **Step 7: Measure calibration results & WAF gate:**
  - Verify clean benchmarks (`gov.uk`, `wikipedia.org`, `news.ycombinator.com`, `ozanozdil.com`, `example.com`) land in `A`/`A+` and `memurlar.net` lands in `D`/`F`; adjust rubric constants if warranted (documenting in `SCORING_VERSION`).
  - Compute `blocked_waf` ratio across the 25–30 seeds. Report exact count/list to Ozan: if `<= 30%`, proceed to expand to 100 sites; if `> 30%`, pause and present Approach 2 (external VPS Playwright) trade-offs.
- [ ] **Step 8: Visual & live verification via `browser` subagent on `https://score.ozanozdil.com` (desktop + mobile, light + dark theme, EN/TR toggle, `/s/memurlar.net` red-box overlay toggle, `/metodoloji`, `/badge/memurlar.net.svg`, `/og/memurlar.net.png`) and verify zero console/CSP errors.**
