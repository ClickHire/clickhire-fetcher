# clickhire-fetcher — ClickHire browser worker

A GitHub Actions worker that reads public company careers pages with a real
browser (Playwright + Chromium) and returns candidate job postings. It is the
**backup route** for the pages the cheaper tiers cannot read: JavaScript
boards, "load more" buttons, and paginated listings. The tier order stays:
ATS fast path → raw HTML → TinyFetch render → **this worker**.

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
2. The worker takes the next **25 unprocessed targets** from
   `queue/targets.json`, in queue order. The concurrency group guarantees
   only one run executes at a time, so two runs can never fetch the same
   companies.
3. Per company: open the careers page in headless Chromium (20s load budget,
   4s to settle), scroll to trigger lazy loading, click "load more" up to
   **5 times**, follow "next page" up to **2 times** (3 pages total), then
   extract job postings — JSON-LD `JobPosting` blocks first, then the
   job-looking links on the page.
4. The run writes `results/<run-id>.json` and updates `queue/progress.json`,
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
```

## Files

| File | What it is |
|---|---|
| `.github/workflows/fetch.yml` | Schedule (every 6h) + manual trigger, one-run-at-a-time, commit results back |
| `worker/fetch.mjs` | The fetcher: Chromium, scroll, load-more, pagination, extraction |
| `package.json` | Minimal deps — Playwright only |
| `queue/targets.json` | The queue (seed: first 50 v25 targets) |
| `queue/progress.json` | Per-company progress, updated every run |
| `results/` | One JSON file per run (committed by the workflow) |
