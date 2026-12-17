// ClickHire fetcher worker — API fast lane (tier 0).
//
// What it does:
//   Reads queue/targets.json and fetches every queued company whose careers
//   page lives on a Greenhouse, Ashby, Lever, or Workable job board —
//   directly from that board's PUBLIC job-board API (no login, no API key,
//   no browser):
//     Greenhouse: GET boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true
//     Ashby:      GET api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true
//     Lever:      GET api.lever.co/v0/postings/{slug}?mode=json
//     Workable:   GET apply.workable.com/api/v1/widget/accounts/{slug}?details=true
//   These are the same requests the public career pages make. They return
//   clean JSON in under a second, with no bot guard and no browser.
//
// Why it exists:
//   The browser worker (worker/fetch.mjs) needs up to ~150s per company and
//   covers ~25 targets per run, so the whole queue takes ~26 days to cycle.
//   The Greenhouse/Ashby/Lever/Workable targets refresh every run instead, and
//   the browser slots they would have taken go to the other targets.
//
// How it fits the workflow:
//   The workflow runs this script FIRST, then the browser worker. This
//   script writes its results to results/api-<run-id>.json and marks every
//   API target in queue/progress.json with a terminal status — and the
//   browser worker only picks targets with NO terminal status, so an API
//   target is never double-fetched. If this script crashes, progress saved
//   so far still counts and the browser worker covers the rest.
//
// What it never does:
//   - Never guesses a board token/slug from a company name. The token/slug
//     comes only from the careers URL (first path segment). A URL that does
//     not parse to a slug is left for the browser worker.
//   - Never applies to any job, never fills in a form, never logs in.
//   - Never uses secrets or API keys. There is nothing secret in this repo.
//   - Never closes jobs on a failed read: a failed board keeps its old
//     status (needs-review) instead of being marked done with 0 jobs.
//     Only a complete, successful read that lists 0 jobs is "done, 0 jobs".
//
// Output format:
//   Identical to the browser worker's results/<run-id>.json — same summary
//   shape, same per-target result shape, same job shape ({title, url,
//   location}) — so the ingestion pipeline cannot tell them apart. The only
//   difference is method: "api" instead of "browser".
//
// Usage:
//   node worker/fetch-api.mjs            (all queued API targets)
//   FETCH_API_SMOKE=1 node worker/fetch-api.mjs   (first API target only,
//                                          writes results/api-smoke-*.json,
//                                          does NOT touch progress.json)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Config — overridable with environment variables.
// ---------------------------------------------------------------------------
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const QUEUE_PATH = process.env.QUEUE_PATH || join(ROOT, 'queue', 'targets.json');
const PROGRESS_PATH = process.env.PROGRESS_PATH || join(ROOT, 'queue', 'progress.json');
const RESULTS_DIR = process.env.RESULTS_DIR || join(ROOT, 'results');

const SMOKE = process.env.FETCH_API_SMOKE === '1';

// Same per-company job cap as the browser worker.
const MAX_JOBS_PER_COMPANY = 200;
const REQUEST_TIMEOUT_MS = 20_000; // give up on one API call after 20s
const POLITE_DELAY_MS = 300; // pause between boards (sub-second calls; be polite)
const MAX_429_WAIT_MS = 60_000; // longest to honour a Retry-After header

const RUN_ID =
  process.env.GITHUB_RUN_ID || `local-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const API_RUN_ID = `api-${RUN_ID}`;
const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// Small helpers (kept identical to worker/fetch.mjs where the pipeline cares).
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function saveJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
}

/** Strip tracking params so the same posting seen twice dedupes to one URL. */
function normalizeUrl(raw, base) {
  try {
    const u = new URL(raw, base);
    for (const key of [...u.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_')) u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Board identification — host only, never the company name.
// ---------------------------------------------------------------------------
/**
 * Returns { ats: 'greenhouse'|'ashby'|'lever'|'workable', slug } when the
 * careers URL lives on one of the API-covered boards, otherwise null. The slug is
 * always the first path segment of the careers URL (Greenhouse also accepts
 * an /embed?for=<token> board URL). A URL with no usable slug returns null
 * so the browser worker handles it instead.
 */
function classifyTarget(target) {
  let u;
  try {
    u = new URL(target.careers_url);
  } catch {
    return null;
  }
  const host = (u.hostname || '').toLowerCase();
  const segments = u.pathname.split('/').filter(Boolean);
  // pathname stays percent-encoded, but the fetchers encodeURIComponent()
  // the slug again — decode once here so a slug with a space (e.g. Ashby
  // "Dominion Dynamics", stored as Dominion%20Dynamics) is encoded exactly
  // once. Without this the % itself gets encoded to %25 and the board 404s.
  let first = segments[0] || null;
  if (first) {
    try {
      first = decodeURIComponent(first);
    } catch {
      // Not valid percent-encoding — keep the raw segment.
    }
  }

  if (host.endsWith('greenhouse.io')) {
    // EU-fronted boards (job-boards.eu.greenhouse.io) use the same API host
    // — verified live 2026-12-09 (Ebury returned 180 jobs); the
    // boards-api.eu.greenhouse.io host does not resolve, so do not use it.
    let slug = first;
    if (slug === 'embed') {
      slug = u.searchParams.get('for') || null;
    }
    return slug ? { ats: 'greenhouse', slug } : null;
  }
  if (host.endsWith('ashbyhq.com')) {
    return first ? { ats: 'ashby', slug: first } : null;
  }
  if (host.endsWith('lever.co')) {
    return first ? { ats: 'lever', slug: first } : null;
  }
  if (host === 'apply.workable.com') {
    // Account slug is the first path segment (apply.workable.com/{slug}).
    // jobs.workable.com/company/<id>/... URLs carry no account slug, so
    // they return null here and stay with the browser worker.
    return first ? { ats: 'workable', slug: first } : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP — one call, one 429 retry, typed failures.
// ---------------------------------------------------------------------------
class ApiError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // 'not-found' | 'transient' | 'bad-response'
  }
}

const USER_AGENT =
  'ClickHire-fetcher/1.0 (public job-board API reader; +https://github.com/ClickHire/clickhire-fetcher)';

/**
 * GET JSON from a public job-board API. Returns the parsed body.
 * - 404: the board does not exist (bad/stale slug) -> 'not-found'.
 * - 429: honour Retry-After (capped), retry once, then 'transient'.
 * - 5xx / network error / non-JSON: 'transient' (retryable) or 'bad-response'.
 */
async function getJson(url) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApiError('transient', `request failed: ${String(err.message || err).split('\n')[0]}`);
  }
  if (response.status === 404) {
    throw new ApiError('not-found', `HTTP 404 — board not found at ${new URL(url).hostname}`);
  }
  if (response.status === 429) {
    const retryAfter = parseInt(response.headers.get('retry-after') || '5', 10);
    const waitMs = Math.min(
      Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000,
      MAX_429_WAIT_MS,
    );
    await sleep(waitMs);
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new ApiError(
        'transient',
        `request failed after 429 retry: ${String(err.message || err).split('\n')[0]}`,
      );
    }
    if (response.status === 429) {
      throw new ApiError('transient', 'HTTP 429 — rate limited even after retry');
    }
    if (response.status === 404) {
      throw new ApiError('not-found', `HTTP 404 — board not found at ${new URL(url).hostname}`);
    }
  }
  if (!response.ok) {
    throw new ApiError('transient', `HTTP ${response.status} from ${new URL(url).hostname}`);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new ApiError('bad-response', 'response was not JSON');
  }
  return body;
}

// ---------------------------------------------------------------------------
// Per-ATS mappers — each returns [{ title, url, location }] in the browser
// worker's job shape. Location is null when the board does not give one.
// ---------------------------------------------------------------------------
function dedupeJobs(jobs) {
  const byUrl = new Map();
  for (const j of jobs) {
    if (!j.title || !j.url) continue;
    const url = normalizeUrl(j.url, 'https://example.com');
    if (!url || byUrl.has(url)) continue;
    byUrl.set(url, { title: j.title.trim(), url, location: j.location || null });
  }
  return [...byUrl.values()].slice(0, MAX_JOBS_PER_COMPANY);
}

async function fetchGreenhouse(slug) {
  const body = await getJson(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true&pay_transparency=true`,
  );
  if (!body || !Array.isArray(body.jobs)) {
    throw new ApiError('bad-response', 'Greenhouse response had no jobs array');
  }
  return dedupeJobs(
    body.jobs.map((j) => ({
      title: j.title || null,
      url: j.absolute_url || null,
      location: j.location && j.location.name ? j.location.name : null,
    })),
  );
}

async function fetchAshby(slug) {
  const body = await getJson(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
  );
  if (!body || !Array.isArray(body.jobs)) {
    throw new ApiError('bad-response', 'Ashby response had no jobs array');
  }
  return dedupeJobs(
    body.jobs
      // Unlisted postings are not live jobs — drop them, never report them.
      .filter((j) => j.isListed !== false)
      .map((j) => ({
        title: j.title || null,
        url: j.jobUrl || null,
        location: typeof j.location === 'string' && j.location ? j.location : null,
      })),
  );
}

async function fetchLever(slug) {
  const body = await getJson(
    `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
  );
  if (!Array.isArray(body)) {
    throw new ApiError('bad-response', 'Lever response was not a postings array');
  }
  let postings = body;
  if (postings.length === 0) {
    // An empty list can mean "EU-hosted board on the wrong host" as well as
    // "genuinely no jobs". One try on the EU host settles it: a non-empty
    // EU result wins; a 404 there means it was a genuinely empty US board.
    try {
      const euBody = await getJson(
        `https://api.eu.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
      );
      if (Array.isArray(euBody) && euBody.length > 0) postings = euBody;
    } catch (err) {
      if (!(err instanceof ApiError) || err.kind !== 'not-found') throw err;
      // EU host 404 -> not an EU board; keep the empty US result.
    }
  }
  return dedupeJobs(
    postings.map((p) => ({
      title: p.text || null,
      url: p.hostedUrl || null,
      location:
        p.categories && typeof p.categories.location === 'string' && p.categories.location
          ? p.categories.location
          : null,
    })),
  );
}

function workableLocation(j) {
  const parts = [j.city, j.state, j.country].filter(
    (v) => typeof v === 'string' && v.trim(),
  );
  if (parts.length) return parts.join(', ');
  if (j.telecommuting) return 'Remote';
  return null;
}

async function fetchWorkable(slug) {
  const body = await getJson(
    `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`,
  );
  if (!body || !Array.isArray(body.jobs)) {
    throw new ApiError('bad-response', 'Workable response had no jobs array');
  }
  // The widget can return one row per location for the same posting —
  // collapse by shortcode, preferring a US row's location so downstream
  // US filtering sees the US opening when one exists.
  const byShortcode = new Map();
  for (const j of body.jobs) {
    const key = j.shortcode || j.url;
    if (!key) continue;
    const existing = byShortcode.get(key);
    if (!existing || (existing.country !== 'United States' && j.country === 'United States')) {
      byShortcode.set(key, j);
    }
  }
  return dedupeJobs(
    [...byShortcode.values()].map((j) => ({
      title: j.title || null,
      url: j.url || j.shortlink || null,
      location: workableLocation(j),
    })),
  );
}

const FETCHERS = { greenhouse: fetchGreenhouse, ashby: fetchAshby, lever: fetchLever, workable: fetchWorkable };

// ---------------------------------------------------------------------------
// One target, start to finish — never throws.
// ---------------------------------------------------------------------------
async function fetchTarget(target, board) {
  const result = {
    company: target.company,
    careers_url: target.careers_url,
    ats_hint: board.ats,
    status: 'needs-review',
    method: 'api',
    raw_found: 0,
    jobs: [],
    fetched_at: nowIso(),
    note: '',
  };
  try {
    const jobs = await FETCHERS[board.ats](board.slug);
    result.jobs = jobs;
    result.raw_found = jobs.length;
    result.status = 'done';
    result.note =
      jobs.length === 0
        ? 'board read via public API, no jobs listed'
        : `${jobs.length} candidate job(s) found via public API (IT/US filtering happens in the app)`;
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'not-found') {
      // The board is gone (bad/stale slug). Mark failed so the queue does
      // not keep it — a human can re-queue it with a corrected URL.
      result.status = 'failed';
      result.note = `board not found via public API (${err.message}) — check the careers URL`;
    } else if (err instanceof ApiError && err.kind === 'bad-response') {
      result.status = 'failed';
      result.note = `board unreadable via public API (${err.message}) — API shape may have changed`;
    } else {
      // Transient (rate limit, 5xx, network): needs-review, never "done
      // with 0 jobs" — a failed read must not silently close the board.
      result.status = 'needs-review';
      result.note = `transient API error (${err.message || err}) — retry later`;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Main: pick the queued API targets, run them, write results + progress.
// ---------------------------------------------------------------------------
async function main() {
  const queue = loadJson(QUEUE_PATH, []);
  if (!Array.isArray(queue) || queue.length === 0) {
    console.log('Queue is empty — nothing to fetch. Add targets to queue/targets.json.');
    return;
  }

  const progress = loadJson(PROGRESS_PATH, {
    version: 1,
    updated_at: null,
    run_count: 0,
    last_run_id: null,
    counts: { done: 0, needs_review: 0, failed: 0 },
    targets: {},
  });
  const TERMINAL = new Set(['done', 'needs-review', 'failed']);

  // API targets only: careers URL on a Greenhouse/Ashby/Lever/Workable host,
  // and no terminal status yet. Same terminal rule as the browser worker,
  // so the two steps can never pick the same company in one run.
  const apiTargets = queue
    .map((t) => ({ target: t, board: classifyTarget(t) }))
    .filter(({ target, board }) => board && !TERMINAL.has(progress.targets[target.company]?.status));
  const batch = SMOKE ? apiTargets.slice(0, 1) : apiTargets;
  if (batch.length === 0) {
    console.log('No pending Greenhouse/Ashby/Lever/Workable API targets — nothing for the fast lane.');
    return;
  }
  console.log(`API fast lane ${API_RUN_ID}: ${batch.length} target(s).`);

  const results = [];
  for (const { target, board } of batch) {
    console.log(`- ${target.company} (${board.ats}/${board.slug})`);
    const result = await fetchTarget(target, board);
    results.push(result);
    console.log(`  -> ${result.status}: ${result.note} (${result.raw_found} jobs)`);
    if (!SMOKE) {
      progress.targets[target.company] = {
        status: result.status,
        run_id: API_RUN_ID,
        fetched_at: result.fetched_at,
        jobs_found: result.raw_found,
        note: result.note,
      };
      saveJson(PROGRESS_PATH, progress); // saved after each target, so a crash loses nothing
    }
    await sleep(POLITE_DELAY_MS);
  }

  const finishedAt = nowIso();
  const remaining = queue.filter(
    (t) => !TERMINAL.has(progress.targets[t.company]?.status),
  ).length;
  const summary = {
    run_id: API_RUN_ID,
    run_at: finishedAt,
    batch_size: batch.length,
    attempted: results.length,
    done: results.filter((r) => r.status === 'done').length,
    needs_review: results.filter((r) => r.status === 'needs-review').length,
    failed: results.filter((r) => r.status === 'failed').length,
    raw_found: results.reduce((n, r) => n + r.raw_found, 0),
    // IT/US filtering happens in the ClickHire app, not here — so these are
    // filled in by the agent side when the results are ingested.
    it_kept: null,
    non_it_excluded: null,
    targets_remaining_queued: remaining,
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  const fileName = SMOKE ? `api-smoke-${RUN_ID}.json` : `${API_RUN_ID}.json`;
  saveJson(join(RESULTS_DIR, fileName), { summary, results });
  console.log(`Results written to results/${fileName}.`);

  if (!SMOKE) {
    progress.run_count += 1;
    progress.last_run_id = API_RUN_ID;
    progress.updated_at = finishedAt;
    progress.counts = {
      done: Object.values(progress.targets).filter((t) => t.status === 'done').length,
      needs_review: Object.values(progress.targets).filter((t) => t.status === 'needs-review')
        .length,
      failed: Object.values(progress.targets).filter((t) => t.status === 'failed').length,
    };
    saveJson(PROGRESS_PATH, progress);
    console.log(
      `Progress: ${summary.done} done, ${summary.needs_review} needs-review, ${summary.failed} failed; ${summary.targets_remaining_queued} queued targets remain.`,
    );
  }
}

main().catch((err) => {
  // A crash here must not take the browser worker down with it: progress
  // saved so far still counts, and the browser step covers the rest.
  // The crash is loud in the workflow log and the missing results file.
  console.error('API fast lane crashed (browser worker will still run):', err);
  process.exit(0);
});
