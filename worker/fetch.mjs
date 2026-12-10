// ClickHire fetcher worker — GitHub Actions browser worker (tier 4).
//
// What it does:
//   Reads the next batch of unprocessed targets from queue/targets.json,
//   visits each company's public careers page with real Chromium, scrolls,
//   clicks "load more" (max 5), follows pagination (max 2 follows = 3 pages),
//   and extracts candidate job postings (title, URL, location).
//
// What it never does:
//   - Never applies to any job, never fills in any form, never logs in.
//   - Never tries to get past a bot guard: a block/CAPTCHA is a stop sign —
//     the target is marked needs-review and the worker moves on.
//   - Never uses secrets or API keys. There is nothing secret in this repo.
//
// Results flow:
//   Each run writes results/<run-id>.json and updates queue/progress.json.
//   The workflow commits both back to the repo; the agent side picks the
//   results up from the repo and feeds them into the ClickHire ingestion
//   pipeline (which applies the IT-only and US-only filters centrally).
//
// Usage:
//   node worker/fetch.mjs            (next batch of BATCH_SIZE targets)
//   FETCH_SMOKE=1 node worker/fetch.mjs   (first queued target only,
//                                          writes results/smoke-*.json,
//                                          does NOT touch progress.json)

import { chromium } from 'playwright';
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

const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '25', 10);
const SMOKE = process.env.FETCH_SMOKE === '1';

// Per-company browser budget (from the parallel-bot plan, 2026-12-04).
const LOAD_TIMEOUT_MS = 20_000; // give up loading after 20s
const SETTLE_MS = 4_000; // let the JavaScript settle after load
const MAX_LOAD_MORE_CLICKS = 5;
const MAX_PAGE_FOLLOWS = 2; // 2 follows = 3 pages total
const MAX_SCROLL_STEPS = 12;
const MAX_JOBS_PER_COMPANY = 200;
const TARGET_WALL_CLOCK_MS = 150_000; // abandon a stuck page after 150s
const POLITE_DELAY_MS = 1_000; // pause between companies

const RUN_ID =
  process.env.GITHUB_RUN_ID || `local-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// Small helpers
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
// Bot-guard detection — a block is a stop sign, never something to work around.
// ---------------------------------------------------------------------------
const BLOCK_PATTERNS =
  /captcha|verify you are human|verify you're human|are you a robot|access denied|unusual traffic|please verify|attention required|bot detection|not a robot|confirm you are human/i;

function looksBlocked({ status, title, bodyText }) {
  if (status === 403 || status === 429) return `HTTP ${status}`;
  if (BLOCK_PATTERNS.test(title || '')) return `block page title: "${title}"`;
  const sample = (bodyText || '').slice(0, 20_000);
  if (BLOCK_PATTERNS.test(sample)) return 'block wording found on page';
  return null;
}

// ---------------------------------------------------------------------------
// Extraction — runs inside the rendered page.
// ---------------------------------------------------------------------------
const EXTRACT_IN_PAGE = () => {
  // 1) JSON-LD JobPosting blocks (the cleanest source when a board has them).
  const jsonLdJobs = [];
  for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(el.textContent || '');
      const items = Array.isArray(data) ? data : data['@graph'] || [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const type = item['@type'];
        const isJob = type === 'JobPosting' || (Array.isArray(type) && type.includes('JobPosting'));
        if (!isJob) continue;
        const loc = item.jobLocation;
        const locObj = Array.isArray(loc) ? loc[0] : loc;
        const address = locObj && typeof locObj === 'object' ? locObj.address || locObj : null;
        const location =
          typeof locObj === 'string'
            ? locObj
            : address
              ? [address.addressLocality, address.addressRegion, address.addressCountry]
                  .filter(Boolean)
                  .join(', ') || null
              : null;
        jsonLdJobs.push({
          title: item.title || null,
          url: item.url || null,
          location,
        });
      }
    } catch {
      // Broken JSON-LD on the page — ignore it, the link scan below still runs.
    }
  }

  // 2) Link scan: anchors whose href looks like a job posting.
  const JOB_HREF = /(job|career|position|opening|vacanc|posting)/i;
  const EXCLUDE_HREF = /(login|sign[-_]?in|sign[-_]?up|register|apply-now|talent-pool|upload|newsletter)/i;
  const GENERIC_TEXT = /^(apply|view|learn more|see all jobs|read more|details?|view job|view all)$/i;

  const linkJobs = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    if (!JOB_HREF.test(href) || EXCLUDE_HREF.test(href)) continue;
    // Skip links back to the page itself (site navigation, not a posting).
    // NOTE: use window.location explicitly — a local `location` variable in
    // this block would shadow the global and break this check.
    let abs = null;
    try {
      abs = new URL(href, window.location.href).href;
    } catch (err) {
      if (err instanceof TypeError) continue; // genuinely unparseable href
      throw err; // a real bug — surface it, never swallow it silently
    }
    if (abs.split('#')[0] === window.location.href.split('#')[0]) continue;
    // Skip bare listing pages (e.g. a nav link to the main /careers page).
    const path = new URL(abs).pathname.replace(/\/$/, '');
    if (/\/(careers|jobs|job|openings|positions|vacancies)$/i.test(path)) continue;
    const title = (a.getAttribute('aria-label') || a.textContent || '').trim().replace(/\s+/g, ' ');
    if (!title || title.length < 3 || title.length > 120 || GENERIC_TEXT.test(title)) continue;
    if (/^careers$/i.test(title)) continue; // nav label, not a job title
    // Location is filled only from JSON-LD (authoritative when present).
    // Guessing it from nearby page text attached the wrong city to jobs,
    // and a wrong location is worse than none — the app treats null as
    // "unknown, verify".
    linkJobs.push({ title, url: href, location: null });
  }

  return { jsonLdJobs, linkJobs };
};

function mergeJobs(jsonLdJobs, linkJobs, baseUrl) {
  const byUrl = new Map();
  const add = (title, rawUrl, location) => {
    if (!title || !rawUrl) return;
    const url = normalizeUrl(rawUrl, baseUrl);
    if (!url || byUrl.has(url)) return;
    byUrl.set(url, { title: title.trim(), url, location: location || null });
  };
  // JSON-LD first (it carries the best location data), then the link scan.
  for (const j of jsonLdJobs) add(j.title, j.url, j.location);
  for (const j of linkJobs) {
    const existing = j.url ? byUrl.get(normalizeUrl(j.url, baseUrl)) : null;
    if (existing && !existing.location && j.location) existing.location = j.location;
    else add(j.title, j.url, j.location);
  }
  return [...byUrl.values()].slice(0, MAX_JOBS_PER_COMPANY);
}

// ---------------------------------------------------------------------------
// Browser steps: scroll, "load more", pagination.
// ---------------------------------------------------------------------------
async function scrollToBottom(page) {
  let lastHeight = 0;
  for (let i = 0; i < MAX_SCROLL_STEPS; i++) {
    const height = await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      return document.body.scrollHeight;
    });
    await sleep(800);
    if (height === lastHeight) break;
    lastHeight = height;
  }
}

/** Clicks "load more / show more" buttons, up to the per-company budget. */
async function clickLoadMore(page, state) {
  while (state.loadMoreClicks < MAX_LOAD_MORE_CLICKS) {
    const clicked = await page.evaluate(() => {
      const els = [...document.querySelectorAll('button, a, [role="button"]')];
      const btn = els.find((el) => {
        if (!el.offsetParent) return false; // not visible
        const text = (el.textContent || '').trim();
        return /^(load more|show more|see more|view more|more jobs|show all jobs)/i.test(text);
      });
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!clicked) return;
    state.loadMoreClicks++;
    await sleep(2000);
    await scrollToBottom(page);
  }
}

/** Follows a "next page" link, up to the per-company budget. Returns true if followed. */
async function followNextPage(page, state) {
  if (state.pageFollows >= MAX_PAGE_FOLLOWS) return false;
  const followed = await page.evaluate(() => {
    const next =
      document.querySelector('a[rel="next"]') ||
      [...document.querySelectorAll('a, button')].find((el) => {
        if (!el.offsetParent) return false;
        const text = (el.textContent || '').trim();
        const label = (el.getAttribute('aria-label') || '').trim();
        return /^next$/i.test(text) || /^next$/i.test(label) || text === '›' || text === '»';
      });
    if (!next) return false;
    next.click();
    return true;
  });
  if (!followed) return false;
  state.pageFollows++;
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(2000);
  return true;
}

// ---------------------------------------------------------------------------
// One target, start to finish.
// ---------------------------------------------------------------------------
async function fetchTarget(browser, target) {
  const startedAt = Date.now();
  const result = {
    company: target.company,
    careers_url: target.careers_url,
    ats_hint: target.ats || 'other',
    status: 'needs-review',
    method: 'browser',
    raw_found: 0,
    jobs: [],
    fetched_at: nowIso(),
    note: '',
  };

  let page = null;
  try {
    page = await browser.newPage({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      // TESTING ONLY: local runs behind this VM's MITM egress proxy need it.
      // Never set in the GitHub workflow — runners have direct internet and
      // full certificate validation stays on there.
      ignoreHTTPSErrors: process.env.FETCH_IGNORE_HTTPS_ERRORS === '1',
    });
    page.setDefaultTimeout(LOAD_TIMEOUT_MS);

    let response;
    try {
      response = await page.goto(target.careers_url, {
        waitUntil: 'domcontentloaded',
        timeout: LOAD_TIMEOUT_MS,
      });
    } catch (err) {
      // A load timeout is "could not read properly" — needs-review, not failed.
      result.note = `page load timed out (${err.message.split('\n')[0]})`;
      return result;
    }

    await sleep(SETTLE_MS);

    // Bot guard? Stop sign — mark needs-review and move on.
    const blocked = looksBlocked({
      status: response ? response.status() : 0,
      title: await page.title().catch(() => ''),
      bodyText: await page.evaluate(() => document.body.innerText || '').catch(() => ''),
    });
    if (blocked) {
      result.note = `bot-guard: ${blocked}`;
      return result;
    }

    // Read the board: scroll, load-more, then pagination (each re-scrolled).
    const state = { loadMoreClicks: 0, pageFollows: 0 };
    await scrollToBottom(page);
    await clickLoadMore(page, state);
    while (Date.now() - startedAt < TARGET_WALL_CLOCK_MS && (await followNextPage(page, state))) {
      await scrollToBottom(page);
      await clickLoadMore(page, state);
    }
    if (Date.now() - startedAt >= TARGET_WALL_CLOCK_MS) {
      result.note = 'time budget reached mid-board; jobs found so far are kept';
    }

    const { jsonLdJobs, linkJobs } = await page.evaluate(EXTRACT_IN_PAGE);
    const jobs = mergeJobs(jsonLdJobs, linkJobs, page.url());
    result.jobs = jobs;
    result.raw_found = jobs.length;
    result.status = 'done';
    if (result.note === '') {
      result.note =
        jobs.length === 0
          ? 'board read, no job links found'
          : `${jobs.length} candidate job(s) found (IT/US filtering happens in the app)`;
    }
    return result;
  } catch (err) {
    // Hard error (e.g. DNS failure, Chromium crash on this page).
    result.status = 'failed';
    result.note = `hard error: ${String(err.message || err).split('\n')[0]}`;
    return result;
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Main: pick the next batch from the queue, run it, write results + progress.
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

  // Next unprocessed targets, in queue order. (Single worker + the workflow's
  // concurrency group guarantee no two runs ever pick the same batch.)
  const pending = queue.filter((t) => !TERMINAL.has(progress.targets[t.company]?.status));
  const batch = SMOKE ? pending.slice(0, 1) : pending.slice(0, BATCH_SIZE);
  if (batch.length === 0) {
    console.log('All queued targets already have a terminal status — nothing to fetch.');
    return;
  }
  console.log(`Run ${RUN_ID}: ${batch.length} target(s) (batch size ${BATCH_SIZE}).`);

  // Chromium does not pick up proxy env vars on its own. This VM (and some
  // corporate hosts) route outbound traffic through an authenticated proxy;
  // GitHub-hosted runners have direct internet, so this branch simply does
  // not trigger there. Credentials are split out of the URL because
  // Chromium needs them as separate username/password fields. The proxy URL
  // is read from the environment at runtime — it is never written into
  // this repo.
  const proxyOption = () => {
    const raw =
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy ||
      null;
    if (!raw) return null;
    try {
      const u = new URL(raw);
      const opt = { server: `${u.protocol}//${u.host}` };
      if (u.username) opt.username = decodeURIComponent(u.username);
      if (u.password) opt.password = decodeURIComponent(u.password);
      return opt;
    } catch {
      return { server: raw };
    }
  };
  const proxy = proxyOption();
  const browser = await chromium.launch({
    headless: true,
    // GitHub-hosted Ubuntu runners disable unprivileged user namespaces
    // (AppArmor), so Chromium has no usable sandbox there and launch crashes
    // with "No usable sandbox!" — every scheduled run failed Dec 8-10 with
    // sandbox on. Playwright's guidance for CI is sandbox off; the runner
    // is ephemeral and only visits public career pages.
    chromiumSandbox: false,
    ...(proxy ? { proxy } : {}),
  });
  const results = [];
  try {
    for (const target of batch) {
      console.log(`- ${target.company} (${target.careers_url})`);
      const result = await fetchTarget(browser, target);
      results.push(result);
      console.log(`  -> ${result.status}: ${result.note} (${result.raw_found} jobs)`);
      if (!SMOKE) {
        progress.targets[target.company] = {
          status: result.status,
          run_id: RUN_ID,
          fetched_at: result.fetched_at,
          jobs_found: result.raw_found,
          note: result.note,
        };
        saveJson(PROGRESS_PATH, progress); // saved after each target, so a crash loses nothing
      }
      await sleep(POLITE_DELAY_MS);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const finishedAt = nowIso();
  const summary = {
    run_id: RUN_ID,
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
    targets_remaining_queued: pending.length - batch.length,
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  const fileName = SMOKE ? `smoke-${RUN_ID}.json` : `${RUN_ID}.json`;
  saveJson(join(RESULTS_DIR, fileName), { summary, results });
  console.log(`Results written to results/${fileName}.`);

  if (!SMOKE) {
    progress.run_count += 1;
    progress.last_run_id = RUN_ID;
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
  console.error('Fetcher crashed:', err);
  process.exit(1);
});
