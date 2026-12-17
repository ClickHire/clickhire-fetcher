// ClickHire fetcher worker — free aggregator supplement (tier 0b).
//
// Approved by Sharada 2026-12-16: use free aggregator job sources only if
// safe and secure. Scope enforced here: free, terms-compliant, no payment,
// no signup, no API keys, no personal info, HTTPS only.
//
// Sources integrated (terms verified 2026-12-16, see README):
//   Arbeitnow  — free public API; terms s.11: link back to Arbeitnow.com
//                on the platform, permission revocable at any time.
//   Jobicy     — free public API; fair use: credit Jobicy as source,
//                apply links stay on the original Jobicy job pages.
//   Himalayas  — free public API, no key required; show jobs on our own
//                board with visible Himalayas credit, Apply uses the
//                API applicationLink, never pass on to other boards.
//   Remote OK  — free public API; terms in feed element 0: link back
//                (follow, no nofollow) to the Remote OK job URL and
//                mention Remote OK as source; no logo use.
// Sources deliberately NOT integrated:
//   Adzuna (commercial use = 14-day trial, then paid licence),
//   Remotive (terms bar republishing to other job sites),
//   The Muse (API terms require app registration beyond testing),
//   USAJobs (needs a registered API key) — both pending Sharada's call.
//
// Every role carries source + source_url + verify_first:true so the board
// can label aggregator roles verify-first and show the required credit /
// link-back. Apply URL is always the source-provided URL, never fabricated.
// Filters: IT/software titles only, US or US-remote eligibility only.
// Dedupe: against this run's company-direct results (results/*.json from
// the API fast lane / browser worker — company-direct wins) and within
// the aggregator set itself, on company+title+location and on URL.
//
// Safety: response size cap, malformed data skips the source, HTTP 429 or
// a bot challenge (403) stops that source for the run — never bypassed,
// never retried aggressively. A failed source never closes old jobs; it
// is reported needs-review and the other sources still run.
//
// Usage:
//   node worker/fetch-aggregators.mjs
//   AGG_DRY_RUN=1 RESULTS_DIR=/tmp/agg-results node worker/fetch-aggregators.mjs

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_DIR = process.env.RESULTS_DIR || join(ROOT, 'results');
const DRY_RUN = process.env.AGG_DRY_RUN === '1';

const REQUEST_TIMEOUT_MS = 20_000;
const POLITE_DELAY_MS = 500;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_JOBS_PER_SOURCE = 500;

const RUN_ID =
  process.env.GITHUB_RUN_ID || `local-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const AGG_RUN_ID = `aggregators-${RUN_ID}`;
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const USER_AGENT =
  'ClickHire-fetcher/1.0 (public job-board API reader; +https://github.com/ClickHire/clickhire-fetcher)';

export const SOURCES = {
  arbeitnow: { name: 'Arbeitnow', home: 'https://www.arbeitnow.com' },
  jobicy: { name: 'Jobicy', home: 'https://jobicy.com' },
  himalayas: { name: 'Himalayas', home: 'https://himalayas.app' },
  remoteok: { name: 'Remote OK', home: 'https://remoteok.com' },
};

// ---------------------------------------------------------------------------
// Filters — IT/software only, US / US-remote only.
// ---------------------------------------------------------------------------
const IT_TITLE =
  /\b(software|developer|engineer|engineering|devops|sre|site reliability|data (analyst|scientist|engineer|architect)|business analyst|systems analyst|product (manager|designer|owner)|ux|ui designer|qa|quality assurance|test engineer|security engineer|cyber|cloud|platform engineer|machine learning|ml engineer|ai engineer|full[- ]?stack|front[- ]?end|back[- ]?end|mobile (developer|engineer)|ios|android|web developer|solutions architect|technical (program|project|writer|support)|it (support|analyst|manager|administrator|specialist)|help ?desk|scrum master|database|sql|salesforce (developer|admin|architect)|servicenow|workday (developer|consultant|analyst)|sap (developer|consultant|analyst)|network engineer|systems engineer|infrastructure engineer|release engineer|automation engineer|embedded|firmware|blockchain developer|smart contract)\b/i;
const NON_IT_TITLE =
  /\b(sales|account executive|account manager|marketing|recruiter|recruiting|talent acquisition|customer (support|success|service)|nurse|pharmacist|physician|legal|counsel|attorney|accountant|bookkeeper|human resources|hr (manager|generalist|business partner)|office manager|executive assistant|copywriter|content writer|social media|growth|operations manager|warehouse|driver|teacher|tutor|chat support|fan chat)\b/i;

export function isItRole(title, tags = []) {
  if (!title || typeof title !== 'string') return false;
  if (NON_IT_TITLE.test(title)) return false;
  if (IT_TITLE.test(title)) return true;
  const tagText = (Array.isArray(tags) ? tags : []).join(' ');
  return /\b(software|developer|engineering|devops|data-science|cybersecurity|information-technology)\b/i.test(tagText);
}

const US_LOCATION =
  /\b(united states|usa|u\.s\.a?\.?|us only|remote \(us\)|remote - us|us remote)\b/i;
export function isUsLocation(location) {
  return typeof location === 'string' && US_LOCATION.test(location.trim());
}

// ---------------------------------------------------------------------------
// Normalisation + dedupe.
// ---------------------------------------------------------------------------
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
export const dedupeKey = (company, title, location) =>
  `${norm(company)}|${norm(title)}|${norm(location)}`;

function cleanUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    for (const key of [...u.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_')) u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    return null;
  }
}

/** Build one output job with attribution fields, or null if unusable. */
export function makeJob(source, { company, title, url, location }) {
  const clean = cleanUrl(url);
  if (!company || !title || !clean) return null;
  return {
    company: String(company).trim(),
    title: String(title).trim(),
    url: clean,
    location: location ? String(location).trim() : null,
    source,
    source_name: SOURCES[source].name,
    source_url: clean, // link back to the source listing (terms requirement)
    verify_first: true,
  };
}

// ---------------------------------------------------------------------------
// Per-source mappers — pure functions over parsed JSON (unit-tested).
// Each returns { raw, jobs } where jobs passed IT + US filters.
// ---------------------------------------------------------------------------
export function mapArbeitnowPage(body) {
  if (!body || !Array.isArray(body.data)) throw new Error('Arbeitnow response had no data array');
  const jobs = [];
  for (const j of body.data) {
    if (!j || j.remote !== true || !isUsLocation(j.location)) continue;
    if (!isItRole(j.title, j.tags)) continue;
    const job = makeJob('arbeitnow', {
      company: j.company_name, title: j.title, url: j.url, location: j.location,
    });
    if (job) jobs.push(job);
  }
  return { raw: body.data.length, jobs };
}

export function mapJobicyPage(body) {
  if (!body || !Array.isArray(body.jobs)) throw new Error('Jobicy response had no jobs array');
  const jobs = [];
  for (const j of body.jobs) {
    // Query already filters geo=usa; verify eligibility on the row itself.
    if (!/\b(usa|united states|anywhere)\b/i.test(j.jobGeo || '')) continue;
    if (!isItRole(j.jobTitle, j.jobIndustry)) continue;
    const job = makeJob('jobicy', {
      company: j.companyName, title: j.jobTitle, url: j.url,
      location: `Remote (${j.jobGeo})`,
    });
    if (job) jobs.push(job);
  }
  return { raw: body.jobs.length, jobs, nextCursor: body.nextCursor || null };
}

export function mapHimalayasPage(body) {
  if (!body || !Array.isArray(body.jobs)) throw new Error('Himalayas response had no jobs array');
  const jobs = [];
  for (const j of body.jobs) {
    const restrictions = Array.isArray(j.locationRestrictions) ? j.locationRestrictions : [];
    // Empty restrictions = worldwide (US-eligible); otherwise US must be listed.
    if (restrictions.length && !restrictions.includes('United States')) continue;
    if (!isItRole(j.title, j.parentCategories)) continue;
    const job = makeJob('himalayas', {
      company: j.companyName, title: j.title,
      url: j.applicationLink, // terms: Apply must use applicationLink
      location: restrictions.length ? 'Remote (United States)' : 'Remote (Worldwide)',
    });
    if (job) {
      job.source_url = cleanUrl(j.guid) || job.url; // visible credit link
      jobs.push(job);
    }
  }
  return { raw: body.jobs.length, jobs };
}

export function mapRemoteOk(body) {
  if (!Array.isArray(body)) throw new Error('Remote OK response was not an array');
  // Element 0 is the legal/terms notice, not a job.
  const rows = body.filter((r) => r && r.position && r.company);
  const jobs = [];
  for (const j of rows) {
    if (!isUsLocation(j.location)) continue;
    if (!isItRole(j.position, j.tags)) continue;
    const job = makeJob('remoteok', {
      company: j.company, title: j.position, url: j.url, location: j.location,
    });
    if (job) jobs.push(job);
  }
  return { raw: rows.length, jobs };
}

// ---------------------------------------------------------------------------
// HTTP — HTTPS only, size-capped, 429/403 stop the source (no bypass).
// ---------------------------------------------------------------------------
class SourceStop extends Error {}

async function getJson(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new SourceStop(`refused non-HTTPS URL for ${u.hostname}`);
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'follow',
    });
  } catch (err) {
    throw new SourceStop(`request failed: ${String(err.message || err).split('\n')[0]}`);
  }
  if (response.status === 429) {
    throw new SourceStop('HTTP 429 rate limited — source stopped for this run');
  }
  if (response.status === 403) {
    throw new SourceStop('HTTP 403 (bot challenge or forbidden) — source skipped, never bypassed');
  }
  if (!response.ok) throw new SourceStop(`HTTP ${response.status} from ${u.hostname}`);
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new SourceStop(`response over ${MAX_RESPONSE_BYTES} byte cap — source skipped`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceStop('response was not JSON — source skipped');
  }
}

// ---------------------------------------------------------------------------
// Source fetchers — bounded pages per run, polite delays.
// ---------------------------------------------------------------------------
async function fetchArbeitnow() {
  let raw = 0;
  const jobs = [];
  // 3 pages only: Arbeitnow is Europe-focused (0 US-remote IT roles in
  // 2,801 scanned 2026-12-16) — enough to catch fresh US postings without
  // pulling ~20 MB per run for nothing.
  for (let page = 1; page <= 3; page += 1) {
    const body = await getJson(`https://www.arbeitnow.com/api/job-board-api?page=${page}`);
    const mapped = mapArbeitnowPage(body);
    raw += mapped.raw;
    jobs.push(...mapped.jobs);
    if (mapped.raw === 0) break;
    await sleep(POLITE_DELAY_MS);
  }
  return { raw, jobs };
}

async function fetchJobicy() {
  let raw = 0;
  const jobs = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const url =
      'https://jobicy.com/api/jobs?count=100&geo=usa' +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const mapped = mapJobicyPage(await getJson(url));
    raw += mapped.raw;
    jobs.push(...mapped.jobs);
    cursor = mapped.nextCursor;
    if (!cursor || mapped.raw === 0) break;
    await sleep(POLITE_DELAY_MS);
  }
  return { raw, jobs };
}

async function fetchHimalayas() {
  let raw = 0;
  const jobs = [];
  for (let page = 1; page <= 15; page += 1) {
    const body = await getJson(
      `https://himalayas.app/jobs/api/search?country=US&ai_training=hide&sort=recent&page=${page}`,
    );
    const mapped = mapHimalayasPage(body);
    raw += mapped.raw;
    jobs.push(...mapped.jobs);
    if (mapped.raw === 0) break;
    await sleep(POLITE_DELAY_MS);
  }
  return { raw, jobs };
}

async function fetchRemoteOk() {
  return mapRemoteOk(await getJson('https://remoteok.com/api'));
}

const FETCHERS = {
  arbeitnow: fetchArbeitnow,
  jobicy: fetchJobicy,
  himalayas: fetchHimalayas,
  remoteok: fetchRemoteOk,
};

// ---------------------------------------------------------------------------
// Dedupe against company-direct results already in results/ (direct wins).
// ---------------------------------------------------------------------------
function loadDirectKeys() {
  const keys = new Set();
  const urls = new Set();
  if (!existsSync(RESULTS_DIR)) return { keys, urls };
  for (const file of readdirSync(RESULTS_DIR)) {
    if (!file.endsWith('.json') || file.startsWith('aggregators-')) continue;
    try {
      const data = JSON.parse(readFileSync(join(RESULTS_DIR, file), 'utf8'));
      for (const result of data.results || []) {
        for (const job of result.jobs || []) {
          keys.add(dedupeKey(result.company, job.title, job.location));
          if (job.url) urls.add(job.url);
        }
      }
    } catch {
      // Unreadable results file: ignore it, never crash the supplement.
    }
  }
  return { keys, urls };
}

export function dedupeJobs(jobs, direct) {
  const seenKeys = new Set();
  const seenUrls = new Set();
  const kept = [];
  let duplicates = 0;
  for (const job of jobs) {
    const key = dedupeKey(job.company, job.title, job.location);
    if (
      direct.keys.has(key) || direct.urls.has(job.url) ||
      seenKeys.has(key) || seenUrls.has(job.url)
    ) {
      duplicates += 1;
      continue;
    }
    seenKeys.add(key);
    seenUrls.add(job.url);
    kept.push(job);
  }
  return { kept, duplicates };
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------
async function main() {
  const direct = loadDirectKeys();
  const perSource = {};
  const allJobs = [];

  for (const source of Object.keys(FETCHERS)) {
    try {
      const { raw, jobs } = await FETCHERS[source]();
      const capped = jobs.slice(0, MAX_JOBS_PER_SOURCE);
      perSource[source] = { status: 'done', raw, filtered: capped.length, note: '' };
      allJobs.push(...capped);
      console.log(`- ${source}: raw ${raw} -> IT/US filtered ${capped.length}`);
    } catch (err) {
      perSource[source] = {
        status: 'needs-review', raw: 0, filtered: 0,
        note: String(err.message || err),
      };
      console.log(`- ${source}: needs-review (${perSource[source].note})`);
    }
    await sleep(POLITE_DELAY_MS);
  }

  const { kept, duplicates } = dedupeJobs(allJobs, direct);
  for (const source of Object.keys(perSource)) {
    perSource[source].new_unique = kept.filter((j) => j.source === source).length;
  }
  console.log(`Dedupe: ${allJobs.length} filtered -> ${kept.length} new unique (${duplicates} duplicates dropped).`);

  // Group by company+source into the pipeline result shape.
  const groups = new Map();
  for (const job of kept) {
    const gk = `${job.source}|${norm(job.company)}`;
    if (!groups.has(gk)) {
      groups.set(gk, {
        company: job.company,
        careers_url: SOURCES[job.source].home,
        ats_hint: job.source,
        status: 'done',
        method: 'aggregator',
        source: job.source,
        source_name: job.source_name,
        verify_first: true,
        raw_found: 0,
        jobs: [],
        fetched_at: nowIso(),
        note: `via ${job.source_name} free API — verify-first, credit/link-back required`,
      });
    }
    const group = groups.get(gk);
    group.jobs.push({
      title: job.title, url: job.url, location: job.location,
      source: job.source, source_name: job.source_name,
      source_url: job.source_url, verify_first: true,
    });
    group.raw_found = group.jobs.length;
  }

  const summary = {
    run_id: AGG_RUN_ID,
    run_at: nowIso(),
    dry_run: DRY_RUN,
    sources: perSource,
    raw_found: Object.values(perSource).reduce((n, s) => n + s.raw, 0),
    filtered: allJobs.length,
    duplicates_dropped: duplicates,
    new_unique: kept.length,
    attribution:
      'Arbeitnow: link back to Arbeitnow.com. Jobicy: credit Jobicy, apply links stay on Jobicy. ' +
      'Himalayas: visible credit + applicationLink. Remote OK: followed link back + name as source.',
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  const fileName = DRY_RUN ? `aggregators-smoke-${RUN_ID}.json` : `${AGG_RUN_ID}.json`;
  writeFileSync(
    join(RESULTS_DIR, fileName),
    JSON.stringify({ summary, results: [...groups.values()] }, null, 2) + '\n',
  );
  console.log(`Results written to results/${fileName}.`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    // A crash here must not take the other fetcher steps down with it.
    console.error('Aggregator supplement crashed (other steps still run):', err);
    process.exit(0);
  });
}
