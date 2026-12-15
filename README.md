# nuxt.fyi

> Spots Nuxt sites being shared on Bluesky and posts screenshots of them.

[👉 &nbsp;Check it out](https://nuxt.fyi/)

The aim of [nuxt.fyi](https://nuxt.fyi/) is to celebrate sites built with [Nuxt](https://nuxt.com/) in the wild.

It watches the Bluesky [Jetstream](https://github.com/bluesky-social/jetstream) firehose, pulls every link out of every post, and for each new domain asks: *is this built with Nuxt?* When the answer is yes, it posts a screenshot on [Bluesky](https://bsky.app/profile/nuxt.fyi).

The [public dashboard](https://nuxt.fyi/) shows everything that's been detected, broken down by version and recency.

## Features

- Detection signals across HTML and a Playwright runtime probe (`<div id="__nuxt">`, `__NUXT_DATA__`, `window.__NUXT__`, `meta[name=generator]`, `/_nuxt/` assets)
- Nuxt module detection from the same HTML (`@nuxt/ui`, `@nuxt/icon`, `@nuxtjs/color-mode`, `nuxt-og-image`, `nuxt-schema-org`)
- Screenshots taken in a persistent Chromium context, with layered cookie-banner suppression (GTM consent cookie, CSS overlay, and a pinned [`I-Still-Dont-Care-About-Cookies`](https://github.com/OhMyGuus/I-Still-Dont-Care-About-Cookies) extension)
- Discord + Bluesky notifications with rate-limit-aware posting
- @-mention triggered replies: tag the bot on Bluesky with a URL and it replies with the scan result + screenshot, scanning on the spot if it's a domain we haven't seen yet
- Nuxt 4 dashboard reading the same Postgres database
- Runs on one Vercel project (firehose daemon, queue-consuming pipeline, scanner container and dashboard) with data in Neon Postgres
- Node 24+ only: native TS execution, global `fetch` and `WebSocket`

## Try it out locally

You will need a [Discord webhook URL](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks) and, optionally, a Bluesky account with an [app password](https://bsky.app/settings/app-passwords) for posting.

```bash
cp .env.example .env
# edit .env: set DATABASE_URL (a Neon dev branch, or any Postgres you have) and
# DISCORD_WEBHOOK_URL (and BLUESKY_* if you want)

npm install -g pnpm
pnpm install
pnpm db:migrate
pnpm install-extension
pnpm --filter @nuxt-fyi/scanner exec playwright install chromium

# scanner (terminal 1: screenshot service on :3001)
pnpm dev:scanner

# firehose + every pipeline handler, in one process (terminal 2)
pnpm dev

# dashboard (terminal 3)
pnpm dev:dashboard
```

`VERCEL` is unset locally, so the firehose uses an inline publisher: each message it
publishes runs the real handler in the same process. Detection, capture, notifications
and replies all happen inside `pnpm dev`, which is the quickest way to exercise a change
end to end. Set `VERCEL=1` (with queue credentials) to publish to Vercel Queues instead.

Set `VERBOSE=1` to log every post the daemon sees.

### Dashboard against production data

To work on the dashboard UI without running the daemon, scanner, or a local database,
point it at production:

```bash
# proxies every /api/** request to https://nuxt.fyi
pnpm dev:dashboard:prod

# or serve static dummy data for fully offline UI work
pnpm dev:dashboard:fixtures
```

Override the proxy target with `NUXT_UI_ONLY_TARGET`. Submissions in this mode hit the
live submit endpoint, so a queued domain is a real scan request.

## Manual submissions

The dashboard's home page has a small form for queueing a domain by hand. Under the
hood:

- The dashboard's `POST /api/submit` rate-limits per IP (default 5 / minute, tunable via
  `SUBMIT_RATE_LIMIT` and `SUBMIT_RATE_WINDOW_MS`).
- It calls `decideSubmit` from `@nuxt-fyi/daemon/submit`: canonicalise the domain, check
  the global skip list, and short-circuit with the existing result if the domain has been
  scanned within `RESCAN_AFTER_MS`.
- Otherwise it publishes a `detect` message with `reason: 'submit'`, the same topic the
  firehose uses.

## NSFW classification

Each capture is classified at capture time by a vision model called through
[Vercel AI Gateway](https://vercel.com/docs/ai-gateway), in the scanner
(`services/scanner/src/vision.ts`). The model sees the screenshot and the page text read
from the same page: the title, the meta description, the Open Graph title and description,
and the visible page text. That text is capped at 2,000 characters, metadata included. A
site that only looks ordinary in the image, such as an age gate or a logo-only hero on an
adult site, is labelled from what its text says. Each request returns four fields: how safe
the page is, whether the capture actually shows the page, a coarse site category, and an
alt-text description.

`safety` is one of three labels, and drives what the dashboard and notifications do with the
image:

- `safe` (default): renders normally everywhere.
- `suggestive`: renders normally on the dashboard; Bluesky posts get a `sexual` self-label
  so users can opt to blur via their account preferences.
- `nsfw`: dashboard blurs the image with a click-to-reveal overlay; Bluesky posts get a
  `porn` self-label; Discord posts attach the image as a `SPOILER_*` file rather than
  rendering inline in the embed.

Alongside it, `capture` records what the screenshot actually shows (`ok`, `cookie-wall`,
`bot-challenge`, `error-page`, `blank`, `parked`, `login-wall`, `overlay`) and `category`
places the site in one of a fixed set of buckets (`services/daemon/src/categories.ts`), such
as `ecommerce`, `games`, `government` or `other`. The category is returned as `siteCategory`
by `/api/hits` and `/api/hits/:domain`, and `/api/hits?category=games` lists only that
bucket. Notifications post the og:image instead of a screenshot
whose `capture` isn't `ok`, or go out without an image when there isn't one. The alt text
describes what is visible in one sentence of at most 300 characters, covering the layout
and the key elements ahead of marketing copy. It never opens with "Screenshot of" or "Open
Graph image for", and stays neutral in wording when the page is `suggestive` or `nsfw`. An
image the provider refuses on safety grounds is stored as `nsfw` rather than left
unclassified. Network failures, timeouts and unusable model output leave the row
unclassified.

The model is `VISION_MODEL` (default `google/gemini-3.5-flash-lite`) and is authenticated
with `AI_GATEWAY_API_KEY` in the deployed scanner. Both only affect new captures: re-run the backfill with
`--reclassify` to relabel historical rows. The og:image backfill classifies through
`/classify`, which accepts page text from the caller and downscales images whose longest
edge is over 2,048px before the model call. An image that cannot be decoded is passed
through unchanged.

## Module detection

Confirmed hits also record the Nuxt modules their HTML gives away, in `scans.modules`
(`services/daemon/src/scan/modules.ts`). Each module is matched on a marker it renders
with its default options:

| module | marker |
| --- | --- |
| `@nuxt/ui` | `<style id="nuxt-ui-colors">` from its colors plugin |
| `@nuxt/icon` | `class="iconify i-<prefix>:<name>"` rendered in CSS mode |
| `@nuxtjs/color-mode` | `__NUXT_COLOR_MODE__` in the inline script |
| `nuxt-og-image` | an `og:image` served from `/_og/d/`, `/_og/s/` or `/__og-image__/` |
| `nuxt-schema-org` | `<script data-nuxt-schema-org>` |

Detection only reads the document the scan already fetched, so client-only apps and modules
that leave nothing in the HTML aren't detected. A walled page keeps the modules of the
last readable scan, and a site that stops being Nuxt clears them. `modules` is null for
rows that were never read and an empty array when nothing matched. The list is returned as
`modules` by `/api/hits` and `/api/hits/:domain`, and `/api/hits?module=@nuxt/ui` lists
only the sites using it.

## Architecture

One Vercel project (`nuxt-js/nuxt.fyi`, Root Directory = repo root, region `iad1`), with
Neon Postgres in the same region. Services share the deployment, environment variables and
queue topics:

- `firehose`: a Vercel Daemon (production only). Consumes Jetstream, batches `domains`
  upserts and its resume cursor, and publishes a `detect` message for every domain without
  a fresh scan. @-mention posts publish `reply`. It does no scanning itself.
- `pipeline` (`services/pipeline/`): a Nitro v3 app whose routes are Vercel Queues push
  consumers (`detect`, `capture`, `notify`, `reply`) plus the daily ingest crons and the
  five-minute outbox sweep. Only
  `/api/cron/*` and `/api/diag` are public. The cron routes require
  `Authorization: Bearer $CRON_SECRET`, and `/api/diag` (deployment, region and database
  host) requires `Authorization: Bearer $SCANNER_TOKEN`.
  The handlers themselves live in `@nuxt-fyi/daemon/pipeline`.
- `scanner` (`services/scanner/`, built from `Dockerfile.scanner`): Nitro v3 container
  Function that owns Playwright + the screenshot half of the ImageKit upload. No public
  ingress; the capture handler calls it over a service binding (`SCANNER_URL`) with
  `SCANNER_TOKEN`.
- `dashboard` (`dashboard/`): the public Nuxt app. `/api/submit` publishes `detect`.

Every handler is idempotent under at-least-once delivery: the queue may redeliver,
several deployments can overlap during a rollback, and duplicate messages are normal.
Idempotency keys are per topic, domain and UTC day, and detection keys also carry the
reason. A message that follows a redirect carries the domains it came through (`via`),
which are part of its key, and replies pending on any of them are sent with the
destination's scan. The Bluesky interval is reserved in
Postgres (`meta.bluesky_next_post_at`) so the 15-minute gap holds across every consumer.

The `detect` and `capture` handlers write the message they hand off (`capture`, a redirect
`detect`, `notify`) to the `outbox` table in the same transaction as the scan it follows
from, then publish it and mark it published. A publish that fails leaves the row behind:
a redelivered `detect` that finds its scan fresh republishes it, and the
`/api/cron/outbox` sweep publishes any row still unpublished after a minute, then deletes
rows published more than a week ago.

The whole topology is declared in the root `vercel.json`. Each queue route gets its own
Function with a `queue/v2beta` trigger through Nitro's `vercel.functionRules`, with these
limits (`services/pipeline/nitro.config.ts`):

| topic | maxConcurrency | maxDeliveries |
| --- | --- | --- |
| detect | 8 | 10 |
| capture | 2 | 10 |
| notify | 1 | 200 |
| reply | 2 | 10 |

A handler that throws `RetryLater` is redelivered after the delay it asks for; any other
error backs off exponentially from 5 seconds up to 5 minutes. Messages publish to the
deployment that sent them, so a preview's dashboard feeds that preview's consumers. The
firehose daemon only runs in production.

Locally there is no queue: `pnpm dev` runs the firehose with an inline publisher, so the
whole pipeline executes in one process against `DATABASE_URL`.

ImageKit is the external CDN for screenshots + og:images. Scanner outages degrade quality
(no screenshot) but don't break the pipeline: the og:image is still uploaded and the hit
is still recorded + posted.

## Database

Scans, domains, history and the notification ledger live in Postgres (Neon in production,
reached through `DATABASE_URL`). The schema is versioned:

- Numbered SQL files live in `services/daemon/src/db/migrations/`. The pipeline service's
  Vercel build applies any pending ones before it builds (skipped when `DATABASE_URL` is
  unset), the firehose applies them at boot, and `pnpm db:migrate` does the same against
  `DATABASE_URL`.
- `pnpm import-sqlite /path/to/nuxt-fyi.db` copies an old SQLite database into
  `DATABASE_URL`. It is chunked and idempotent, skips `tranco_rank` (re-ingested), and
  prints per-table source and destination counts.
- Tranco ranks and the published Nuxt version list are refreshed by the pipeline
  service's daily cron routes, which call `ingestTranco` and `ingestNuxtVersions` from
  `@nuxt-fyi/daemon/ingest`. `pnpm ingest-tranco` and `pnpm ingest-nuxt-versions` run the
  same functions by hand; `--force` ignores the 20-hour freshness window.

## Image hosting

Screenshots and og:images are uploaded to [ImageKit](https://imagekit.io) at scan time
so the dashboard can render them through `@nuxt/image` with on-the-fly resizing. The
dashboard renders ImageKit URLs only; for the rare row where the daemon recorded an
og:image origin but the upload didn't land, a plain `<img>` falls back to the upstream
URL.

## Backfill scripts

Idempotent scripts on the daemon side, safe to re-run:

```bash
# Rescan Nuxt-confirmed rows missing an ImageKit screenshot, or with an og:image URL
# recorded but no ImageKit copy. Uses the live scanner; ignores RESCAN_AFTER_MS.
pnpm backfill-images --concurrency=2

# Classify every row that has an image but no nsfw_label, through the scanner's
# /classify endpoint. Add --reclassify after changing VISION_MODEL to relabel all rows.
pnpm backfill-nsfw --concurrency=2

# Re-categorise rows whose category is missing, `other`, or no longer in the list. The
# live page is fetched for its text, and only site_category is written. Add --all after
# changing the category list or prompt, and --after=<domain> to resume an interrupted run.
pnpm backfill-categories --concurrency=2

# Read the modules of confirmed hits scanned before module detection existed. Only the
# HTML is fetched and only modules is written. Add --all after adding a module, and
# --after=<domain> to resume an interrupted run.
pnpm backfill-modules --concurrency=8
```

All four support `--limit=N` and `--dry-run`.

## Admin CLI

These run against `DATABASE_URL` and drive the same handlers through the inline publisher,
so they work locally and from any host with the environment set:

```bash
pnpm rescan example.com another.com

# refresh only the screenshot/og:image on an existing Nuxt hit
pnpm rescan --screenshot-only example.com

# suppress Discord + Bluesky posts even when the domain is newly detected as Nuxt
pnpm rescan --no-notify example.com

# read-only: dump the stored scan, NSFW classification, activity, and notifications.
# Pass --json for machine-readable output.
pnpm status example.com
```

## Credits

Detection heuristics and the GTM consent-cookie trick are lifted from [`nuxtlabs/vue-telescope-analyzer`](https://github.com/nuxtlabs/vue-telescope-analyzer) ❤️

## License

Made with ❤️

Published under [MIT License](./LICENSE).
