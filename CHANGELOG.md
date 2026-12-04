# Changelog

Notable changes, newest first. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Changed

- **The log now fits the free plan's D1 budget.** The stats overview was five
  queries over the whole table behind a 5-minute cache — up to tens of millions
  of rows read per day at 100k log rows. It is now computed at most once every
  4 hours and served from KV (the Overview's `Refresh` bypasses the cache, and
  a stale payload is served when D1 is out of budget), the log list's `COUNT(*)`
  is capped at 5,000 (`5,000+` in the header — paging itself is driven by the
  query's own `limit + 1` probe, so no match becomes unreachable), and logs and
  statistics load per tab instead of at boot. On the write side, an identical
  verdict repeated inside a 30 s window is logged once and `logRetentionDays`
  now defaults to 7 days instead of 30. The Logs search also runs on submit
  rather than per keystroke.
- **One broken API path no longer takes the dashboard with it.** Boot-time
  config loads record their own failures per tab, log/stats failures surface in
  their own view with a retry, and a render error is caught by a boundary that
  swaps only the routed view out.

- **Rebuilds cost zero KV writes when the source is unchanged.** The blocklist
  Durable Object, the cloaked-tracker list and the TIF build now fetch
  conditionally (`If-None-Match` from their published meta) and answer `304`
  without touching KV at all, and a fully revalidated blocklist build returns
  the stored meta instead of rewriting every chunk. On the free plan key count
  *is* the write bill, so chunks grew from 400 KB to 4 MB (2 MB for TIF, which
  the query path reads one at a time): a 16 MB merged list is 5 keys instead of
  41, and each rebuild writes 5 keys and reaps 5 instead of 41+41.
- **Polling reads halved.** Settings now watch the shared `data:version` key
  like every other blob store (a save bumps it), the TIF meta poll went from
  60 s to 10 min, and the ~3.5 MB XOR filter is only re-read when the Durable
  Object publishes a new version. A 30 s window on a warm isolate now costs one
  KV read.
- **Builds are memory-frugal end to end:** sources are fetched one at a time,
  documents are scanned line by line instead of split, suffix collapsing edits
  the parse set in place, and chunks are packed and written one at a time. The
  heaviest practical subscription (hagezi ultimate + gambling, 973k merged
  entries) builds inside the 128 MB isolate instead of dying on it.

### Fixed

- **Clearing the log no longer fails with a 500.** `DELETE /api/logs?clear=1`
  and `DELETE /api/logs/:id` broke as soon as the log search index existed, and
  the retention prune failed silently for the same reason: its delete trigger
  asked FTS to drop rowids the 72-hour backfill never indexed, and that error
  (`database disk image is malformed`) aborts the whole statement. The trigger
  now only maintains rows at or after `fts_cutoff` in `d1_meta` — the horizon
  written when the index is bootstrapped — before every log delete; an existing
  deployment's unguarded trigger is swapped for the guarded one on the first
  delete or search.
- **`merged entries exceed the free-plan ceiling`** — the merged total is now
  checked *between* subscriptions with the actual numbers in the message, and
  `BLOCKLIST_ENTRY_LIMIT` moved from 800,000 to 1,000,000 (the build peaks near
  85 MB there), so a large but legitimate combination rebuilds instead of
  failing after the work is done.

### Added

- **Minimum cache TTL toggle** (`minCacheTtl`, default off): an upstream TTL
  below 300 s is raised to 300 s — in the answer records (the EDNS OPT record
  is never touched) and in the cache `max-age` — so a resolver publishing
  30–60 s TTLs is not re-asked every half minute. Off by default, because a
  record that genuinely changes that fast may then answer for up to 5 minutes.
- **Temporary allow rules**: the Rules tab gains an *Allow for a while* panel
  (domain + minutes, 1–10,080) and a log row's menu gains *Allow for 15
  minutes*. The rule is stored with its deadline in the same KV blob, wins over
  every block layer while it runs, then discards itself at the deadline — the
  clock is checked wherever rules are matched or listed, so expiry needs no
  timer and no write; the dead line leaves the blob on the next load.
- **Threat feed (TIF) blocking** (`tifProtection`, default off): optional layer
  backed by the HaGeZi TIF list (Threat Intelligence Feeds, ~1.4M entries of
  malware, phishing and scam domains). The list exceeds the free-plan CPU
  budget, so a Durable Object build farm parses it and publishes an XOR-16
  filter plus sorted KV chunks; every filter hit is verified exactly, so there
  are no false blocks. Names and CNAME chain targets are checked. Zero cost
  while off; managed from the dashboard Threat feed card (`/api/tif`).

## 2.1.0 — 2026-10-30

### Added

- **Blocked query response** setting (`blockedResponse`): pick what a stopped
  name answers with — `nxdomain` (default), `refused`, `null_ip`
  (`0.0.0.0` / `::`) or `nodata` — from Settings in the dashboard. It covers
  every block layer and the non-`IN` class reject, leaves response routes alone,
  and is part of the answer-cache key so a change takes effect on the next query.

### Fixed

- **Saving one setting no longer resets the rest.** `POST /api/settings` and
  config import merged the patch into the isolate's in-memory cache without
  reading KV first, so a save that landed on a freshly started isolate — any
  upstream/DoH change or toggle flip — wrote `DEFAULT_SETTINGS` over every other
  stored value. The write path now reads before merging, and refuses to save
  (503) instead of overwriting settings it could not read. `SettingsStore.update()`
  refuses too, so no caller can reintroduce it.

## 2.0.0 — 2026-10-25

The community release. Renamed from `dns-filter-worker` to **Sinkker** and
published under the Unlicense.

### Added

- `LICENSE` (Unlicense), `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`,
  issue and pull-request templates.
- Logo and brand assets in `brand/` (`mark.svg`, `icon.svg`, `logo.svg`,
  `social-preview.png`), favicon and touch icon for the dashboard.
- Screenshots in `docs/img/`, regenerated with `npm run screenshots`.
- A "Deploy to Cloudflare" button and badges in the README; a documentation
  split that keeps the README a front page and moves the reference material into
  `docs/`.
- `npm run verify:assets` and an `assets` CI job: the committed dashboard build
  is now checked against `ui/` on every push (and `npm run ui:build` runs in CI,
  which it did not before).

### Changed

- **Breaking:** the Worker is named `sinkker` (`wrangler.toml`). An existing
  deployment keeps its old name and URL until it is re-deployed under the new
  name; set `DASHBOARD_PASSWORD` again with `wrangler secret put` if you do.
  KV and D1 bindings are unchanged, and the Worker migrates its own log columns
  on the first query.
- The npm package is named `sinkker`; the repository moved to
  `github.com/Stillman7896/sinkker` (GitHub redirects the old URL).
- The dashboard is branded Sinkker and its backup files download as
  `sinkker-<timestamp>.json`.
- The README is a front page: what it does, how to deploy it, where to read
  more. The precedence table, storage design and storage limits now live in
  [`docs/architecture.md`](docs/architecture.md), the settings and API reference
  in [`docs/configuration.md`](docs/configuration.md).

### Notes

- Earlier changes are in the git history and in the
  [releases page](https://github.com/Stillman7896/sinkker/releases); this is
  the first entry of this file.
