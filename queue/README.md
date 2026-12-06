# Queue — how targets get in and how progress is tracked

## `targets.json`

The queue: an array of targets, in the order they should be fetched.

```json
[
  { "company": "Abercrombie & Fitch", "careers_url": "http://abercrombie.com/careers", "ats": "other" }
]
```

Fields are the same as `ingestion-targets-v25.json`: `company`, `careers_url`,
`ats` (`greenhouse`, `lever`, `ashby`, `smartrecruiters`, `workday`, or `other`).

**Seeded with the first 50 targets from v25** so the first runs work out of
the box. The real job of this worker is the leftover pile — the needs-review
companies the plain fetcher and TinyFetch could not read (JavaScript boards,
"load more" buttons, pagination). The agent side refills the queue by
appending the next leftover targets (from `ingestion-targets-v25.json`) to
`targets.json` and committing. Never remove entries from `targets.json` —
`progress.json` is what records that a target is finished.

## `progress.json`

One entry per company that has been attempted:

```json
{
  "targets": {
    "Acme Corp": {
      "status": "done | needs-review | failed",
      "run_id": "123456789",
      "fetched_at": "2026-12-05T18:00:00Z",
      "jobs_found": 12,
      "note": "12 candidate job(s) found (IT/US filtering happens in the app)"
    }
  }
}
```

Each run picks the first `BATCH_SIZE` (25) targets in queue order that have
no terminal status (`done`, `needs-review`, `failed`). A run that crashes
mid-batch loses nothing: progress is saved after every target, and the next
run simply picks up the targets that never got a status.

**Resetting a target:** delete its entry from `progress.json` `targets` and
it will be fetched again on the next run. Useful for re-sweeps (e.g. a
company marked `done` more than 30 days ago) — but re-sweep policy is
Sharada's call, not something this worker decides on its own.
