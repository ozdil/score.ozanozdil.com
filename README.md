# score.ozanozdil.com

Open-source, bilingual (EN/TR) web page quality grader and Top 100 leaderboard powered by Cloudflare Browser Run, D1, and R2.

## Overview

`score.ozanozdil.com` renders real pages on Desktop (`1440×900`) and Mobile (`390×844`) viewports in headless Chromium via Cloudflare Browser Run and grades them on a deterministic 0–100 scale (`A+` through `F`):

- **40%** Ads, pop-ups & reading comfort (with mandatory cookie/consent banners isolated from ad penalties)
- **25%** Security & privacy (HTTPS, headers, third-party trackers, initial cookies)
- **20%** Speed & performance (LCP, CLS, TTFB, transfer size, requests, DOM size)
- **15%** Layout, mobile & accessibility (overflow, viewport meta, `lang`, `alt`, typography, tap targets)

Sites returning WAF/bot challenges, `OzanScoreBot` `robots.txt` opt-outs, or hard paywalls/login walls are surfaced neutrally instead of being penalized as `0` / `F`.

## Stack

- **Runtime:** Cloudflare Workers (`wrangler` 4, `nodejs_compat`, Browser Run, D1, R2, Rate Limiting, Cron)
- **Framework:** Astro 7 SSR + Svelte 5 + Tailwind CSS 4 (`@astrojs/cloudflare`)
- **Design System:** Shared typography (`Source Serif 4`, `JetBrainsMono Nerd Font`), darkroom palette, and strict CSP conventions from `ozanozdil.com`

## Local Setup

Requires Node.js `>= 22`.

```bash
npm install
npm run check
npm run test:worker
npm run dev
```

## Documentation

- Design specification: `docs/superpowers/specs/2026-12-22-score-ozanozdil-design.md`
- Implementation plan: `docs/superpowers/plans/2026-12-22-score-ozanozdil.md`
- D1 schema: `migrations/0001_init.sql`

## License

[MIT](LICENSE)
