# SEO and conversion charter for reelsaw.com

This page sets the goals, measurements and limits for ongoing search and conversion work on the
marketing site (`website/`). An agent or a person doing that work reads it first, then the run log.

## Goal

More people who are looking for an AI video clipper find reelsaw.com through search (classic search
and AI answers) and start using Reelsaw, hosted (app.reelsaw.com) or self-hosted.

## KPIs

| Level | Metric | Source |
|---|---|---|
| North star | Hosted signups from non-branded search, per week | PostHog `reelsaw-app` (`signup_completed`), attributed to the website session |
| Traffic | Non-branded clicks and impressions, per week | Search Console `sc-domain:reelsaw.com`, `brand_split` with brand term `reelsaw` |
| Traffic | Pages with impressions on page 1 (position ≤ 10) | Search Console |
| Conversion | Website visitor → `/signup` visit rate | PostHog `reelsaw-website` + `reelsaw-app` |
| Conversion | `/signup` visit → `signup_completed` rate | PostHog `reelsaw-app` |
| Self-host | GitHub referrals and install-section engagement | PostHog `reelsaw-website`, GitHub traffic |

Branded queries ("reelsaw") measure awareness built elsewhere. Report them, but don't count them as
SEO wins.

## Measurement

- **Website**: PostHog project `reelsaw-website`, `$pageview` with `$host` in `reelsaw.com` or
  `www.reelsaw.com` (www redirects to the apex with a 308).
- **App**: PostHog project `reelsaw-app`, with events `$pageview` on `/signup`, `signup_completed`,
  `user.signed_up`, `user.email_verified`, `project.created` and `upgrade_clicked`.
- **Attribution gap**: the two PostHog projects have separate person records, so a signup can't yet
  be traced back to the website landing page or search query. The only link is the `/signup`
  referrer. Closing this gap (UTM or PostHog cross-domain IDs on every website → app link, plus a
  website CTA click event) comes before any conversion experiment.
- **Search**: Search Console via the `gsc` MCP server, which has a read-only (Restricted) service
  account. Submitting sitemaps and requesting indexing need an owner.

## Page targets

Each content file owns a group of pages. The primary query is the one the page's title and H1 are
written for.

| Page | Source | Primary query | Secondary queries |
|---|---|---|---|
| `/` | `website/app/page.tsx`, `content/reelsaw.ts` | reelsaw, ai video clipper | open source opus clip, self-hosted clip maker |
| `/pricing` | `content/pricing.ts` | reelsaw pricing | free ai clip maker |
| `/free-ai-clip-generator-no-watermark` | `content/guides.ts` | free ai clip generator no watermark | free clipping ai without watermark, ai clipper no watermark |
| `/open-source-video-clipper` | `content/guides.ts` | open source video clipper | open source clipping software, opus clip alternative open source |
| `/youtube-to-shorts-converter` | `content/guides.ts` | youtube to shorts converter | youtube short convert |
| `/podcast-to-shorts` | `content/guides.ts` | podcast to shorts | podcast clips ai |
| `/automate-youtube-shorts-n8n`, `-make`, `/zapier-ai-video-clips` | `content/guides.ts` | n8n / make / zapier youtube shorts | automate shorts |
| `/alternatives` | `content/competitors.ts` | opus clip alternatives | free alternatives to opus clip |
| `/alternatives/<slug>` | `content/competitors.ts` | `<competitor> alternative` | `<competitor> free alternative`, `<competitor> vs`, `<competitor> pricing` |
| Use-case pages (`/gta-6-clips`, `/twitch-clips-to-tiktok`, …) | `content/use-cases.ts` | the page's `metaTitle` topic | — |
| `/releases/*` | GitHub releases | none (changelog) | — |

Comparison pages compete with each vendor's own pages. Searchers type "free alternative", "vs" and
"pricing" more often than "open source", so lead with what they type, and state the price
difference with figures and a date.

## How the work runs

1. **Weekly run**: pull Search Console (28 days compared with the previous 28) and PostHog, read the
   run log, check experiments that are due, and pick at most three changes.
2. **One PR per change group**, with a hypothesis, the target pages and queries, and a re-check
   date (4 weeks for titles and metadata, 6–8 weeks for new pages).
3. **Run log**: kept outside this public repository, because it holds production numbers. Each entry
   records what was seen, what changed and why, and the verdict once its re-check date passes.
4. **Monthly review** with the maintainer: trends, experiment results and next priorities.

Public copy rules from `AGENTS.md` still apply. A page never says Reelsaw can or can't do something
that the code says otherwise, and claims about competitors are dated and sourced.

## Without asking / needs approval

**May open a PR without asking first** (the maintainer still reviews and merges):

- Titles, meta descriptions, headings, FAQ blocks and internal links on existing pages
- New guide, use-case or comparison pages that follow the existing content types
- Sitemap, robots, canonical, structured data and `llms.txt` changes
- Website analytics events and UTM parameters on links (no new personal data)

**Needs approval before starting**:

- Pricing, plan names or limits, and anything that changes positioning (the homepage hero, the
  hosted vs self-hosted message)
- Removing or redirecting a page that gets traffic
- Anything off-site: posts (Reddit, HN, X, LinkedIn), outreach, directory or listing submissions
  (see `docs/LISTINGS.md`), guest posts and paid placements
- Paid tools or new third-party scripts on the site
- PostHog experiments and feature flags that change what visitors see
