# clickhire-fetcher — ClickHire browser worker

A GitHub Actions worker that reads public company careers pages and returns
candidate job postings. It runs in two steps (see "How a run works"):
an **API fast lane** for Greenhouse / Ashby / Lever / Workable boards, then the
**browser worker** (Playwright + Chromium) for everything else. The API
fast lane is the ATS fast path in the tier order: ATS fast path → raw HTML
→ TinyFetch render → **this worker (browser)**.

Fetching only. It never applies to any job, never fills in a form, never logs
in anywhere.

## Cost: $0

- **This repo is public, so GitHub Actions standard runners are free and
  unlimited.** That is why the repo is public — on a private repo the free
  allowance is 2,000 minutes a month, which fits a few runs a day but not
  hourly.
- **No card is on file.** GitHub's default spending limit is **$0**, which
  means usage stops instead of charging. Nothing here can produce a bill.
- **No secrets or API keys are needed.** There is nothing secret in this
  repo — the worker reads public careers pages. No keys in code, no keys in
  Actions secrets, nothing to rotate or revoke.

## How a run works

1. The workflow runs every 6 hours (and can be started by hand any time from
   the Actions tab → "ClickHire fetcher" → Run workflow).
2. **API fast lane first.** `worker/fetch-api.mjs` takes every queued target
   whose careers URL lives on a Greenhouse, Ashby, Lever, or Workable board and reads
   it from that board's public job-board API — no login, no key, no browser,
   sub-second per company. It writes `results/api-<run-id>.json` and marks
   each of those targets in `queue/progress.json`.
3. **Aggregator supplement.** `worker/fetch-aggregators.mjs` reads four
   free, terms-compliant aggregator APIs — Arbeitnow, Jobicy, Himalayas,
   Remote OK (no key, no signup, no payment) — filters to IT/software +
   US/US-remote roles, labels every role `source` + `verify_first: true`
   with the credit/link-back each source's terms require, dedupes against
   the company-direct results (direct wins), and writes
   `results/aggregators-<run-id>.json`. Adzuna (commercial licence after
   14-day trial), Remotive (no republishing to job sites), The Muse and
   USAJobs (both need a registered key) are deliberately excluded.
   A 429 or 403 stops that source for the run; nothing is bypassed.
4. **Browser worker second.** `worker/fetch.mjs` takes the next **25
   unprocessed targets** from `queue/targets.json`, in queue order. Because
   step 2 already marked the API targets terminal, the browser never
   double-fetches them. The concurrency group guarantees only one run
   executes at a time, so two runs can never fetch the same companies.
5. Per company (browser step): open the careers page in headless Chromium
   (20s load budget, 4s to settle), scroll to trigger lazy loading, click
   "load more" up to **5 times**, follow "next page" up to **2 times**
   (3 pages total), then extract job postings — JSON-LD `JobPosting` blocks
   first, then the job-looking links on the page.
6. The run writes `results/<run-id>.json` and updates `queue/progress.json`,
   and the workflow commits both back to this repo.

A run that crashes mid-batch loses nothing: progress is saved after every
target, and the next run picks up exactly where it stopped.

## How results flow back into ClickHire

The agent side (Muse) picks up each new `results/*.json` from this repo and
feeds it into the ClickHire ingestion pipeline — the same shape as the
existing batch results (`ingestion/batch-1-results.json`):

```json
{
  "summary": {
    "run_id": "123456789",
    "run_at": "2026-12-05T18:00:00Z",
    "batch_size": 25,
    "attempted": 25, "done": 21, "needs_review": 3, "failed": 1,
    "raw_found": 143,
    "targets_remaining_queued": 225
  },
  "results": [
    {
      "company": "Acme Corp",
      "careers_url": "https://acme.example/careers",
      "ats_hint": "other",
      "status": "done",
      "method": "browser",
      "raw_found": 12,
      "jobs": [
        { "title": "Software Engineer", "url": "https://acme.example/jobs/123", "location": "Austin, TX" }
      ],
      "fetched_at": "2026-12-05T18:00:00Z",
      "note": "12 candidate job(s) found (IT/US filtering happens in the app)"
    }
  ]
}
```

**The worker does not decide what is IT or US.** It returns candidate
postings; the ClickHire app applies the IT-only and US-only filters and the
duplicate check centrally, exactly as it does for every other tier. That is
why `it_kept` / `non_it_excluded` are `null` in the worker's summary — they
are filled in when the results are ingested.

Location is filled only when the page provides structured data (JSON-LD
`JobPosting` blocks). Otherwise it is `null`, and the app treats it as
"unknown — verify" rather than trusting a guess. A wrong city attached to a
posting is worse than none.

## API fast lane (Greenhouse / Ashby / Lever / Workable)

`worker/fetch-api.mjs` reads the queued targets on these four boards
(the rest join as the queue is refilled)
from their public job-board APIs — the same requests the public career
pages make. No login, no API key, no browser, no bot guard.

| Board | Endpoint | Notes |
|---|---|---|
| Greenhouse | `GET boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` | Token = first path segment of the careers URL. EU-fronted boards use the same API host (verified live). 404 = bad slug. |
| Ashby | `GET api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true` | Slug = first path segment. Postings with `isListed=false` are dropped. 404 = bad slug. |
| Lever | `GET api.lever.co/v0/postings/{slug}?mode=json` | Slug = first path segment. An empty result is retried once on `api.eu.lever.co` (EU-hosted boards); a 404 there means a genuinely empty board. 404 = bad slug. |
| Workable | `GET apply.workable.com/api/v1/widget/accounts/{slug}?details=true` | Slug = first path segment of an `apply.workable.com/{slug}` URL. One row per location is collapsed by `shortcode`, preferring a US location. `jobs.workable.com/company/...` URLs carry no slug and stay with the browser worker. 404 = bad slug. |

Rules the script follows:

- **The slug comes only from the careers URL.** It is never guessed from
  a company name. A URL that does not parse to a slug is left for the
  browser worker.
- **A failed read never closes a board.** A 404 (board gone) is `failed`
  with a note to check the URL; a transient error (429, 5xx, network) is
  `needs-review`, never "done with 0 jobs". Only a complete successful read
  listing 0 jobs is `done, 0 jobs`.
- **One 429 retry**, honouring `Retry-After` (capped at 60s), then it gives
  up for that board and moves on. ~300ms between boards.
- **Same output shape as the browser worker** (`results/api-<run-id>.json`,
  same summary and per-target fields, same `{title, url, location}` jobs,
  same 200-jobs-per-company cap) — the only difference is
  `method: "api"`. The ingestion pipeline cannot tell them apart.
- **If the API step crashes, the browser step still runs** — progress saved
  so far still counts, and the browser covers the rest. The crash is loud
  in the workflow log and the missing `results/api-*.json` file.

Workable added 2026-12-16 (Sharada approved): 61 Workable targets in the
queue, 57 pending; dry run read all 57 boards clean, 122 jobs.
Dry run 2026-12-09 against the real queue: 82 targets, 80 done,
2 failed (both Ashby URLs with a `%20` in the slug — malformed careers
URLs, correctly flagged for a human to fix), 3,942 jobs in ~65 seconds.
Full test evidence lives in the run log, not in this repo.

## Bot guards: a stop sign, not a challenge

A 403, a "verify you're human" page, or a CAPTCHA means the target is marked
`needs-review` with a note and left alone — never retried aggressively, never
worked around. No CAPTCHA solving, no proxy rotation, no user-agent rotation.
**Bot-guarded pages are not solved by this worker**; they stay needs-review.
The worker is also polite by design: one company at a time, at least a
second between companies, public pages only.

## Queue and progress

- `queue/targets.json` — the queue (seeded with the first 50 targets from
  `ingestion-targets-v25.json`). The agent side refills it with the next
  leftover targets. See `queue/README.md`.
- `queue/progress.json` — per-company status (`done` / `needs-review` /
  `failed`), updated by every run. Deleting a company's entry re-queues it.

## Setting it up

1. Create a **public** repo named `clickhire-fetcher` under the `clickhire`
   GitHub account.
2. Push this package into it (`git init`, `git add .`, `git commit`, push).
   No secrets to add, no settings to change.
3. Actions tab → "ClickHire fetcher" → Run workflow. Watch the first run:
   it should finish with `Browser-rendered > 0` in the run log — the live
   proof the hosted server could never give.
4. Check `results/<run-id>.json` landed in the repo.

## Two honest limits

- **Scheduled runs pause after 60 days of repo inactivity.** GitHub pauses
  scheduled workflows on a repo with no activity for 60 days. Any push, or a
  manual workflow run, wakes the schedule back up. If the schedule ever goes
  quiet, run it once by hand.
- **Free tiers can change.** GitHub switched minutes to dollars in Oct 2026;
  the design degrades gracefully — if GitHub ever stalls, TinyFetch keeps
  running, and vice versa. No single point of failure.

## Smoke test (local)

```bash
npm install
npx playwright install chromium
FETCH_SMOKE=1 npm run smoke   # first queued target only; does not touch progress.json
FETCH_API_SMOKE=1 npm run smoke:api   # first queued API target only; does not touch progress.json
```

## Files

| File | What it is |
|---|---|
| `.github/workflows/fetch.yml` | Schedule (every 6h) + manual trigger, API fast lane then browser worker, one-run-at-a-time, commit results back |
| `worker/fetch-api.mjs` | The API fast lane: Greenhouse / Ashby / Lever / Workable public job-board APIs, no browser |
| `worker/fetch.mjs` | The browser fetcher: Chromium, scroll, load-more, pagination, extraction |
| `package.json` | Minimal deps — Playwright only |
| `queue/targets.json` | The queue (seed: first 50 v25 targets) |
| `queue/progress.json` | Per-company progress, updated every run |
| `results/` | One JSON file per run (committed by the workflow) |
