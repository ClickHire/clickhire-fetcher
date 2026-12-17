// Mock parsing tests for the aggregator supplement. Run: node --test worker/fetch-aggregators.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapArbeitnowPage, mapJobicyPage, mapHimalayasPage, mapRemoteOk,
  dedupeJobs, isItRole, isUsLocation,
} from './fetch-aggregators.mjs';

test('filters: IT titles and US locations only', () => {
  assert.equal(isItRole('Senior Software Engineer'), true);
  assert.equal(isItRole('Business Analyst'), true);
  assert.equal(isItRole('Account Executive'), false);
  assert.equal(isItRole('Fan Chat Specialist'), false);
  assert.equal(isUsLocation('United States'), true);
  assert.equal(isUsLocation('US Only'), true);
  assert.equal(isUsLocation('Berlin'), false);
  assert.equal(isUsLocation(''), false);
});

test('arbeitnow: remote + US + IT only, attribution carried', () => {
  const { raw, jobs } = mapArbeitnowPage({ data: [
    { company_name: 'Acme', title: 'Backend Developer', remote: true, location: 'United States', url: 'https://www.arbeitnow.com/jobs/1', tags: ['Technology'] },
    { company_name: 'Beta', title: 'Backend Developer', remote: true, location: 'Berlin', url: 'https://www.arbeitnow.com/jobs/2', tags: [] },
    { company_name: 'Gamma', title: 'Sales Manager', remote: true, location: 'USA', url: 'https://www.arbeitnow.com/jobs/3', tags: [] },
    { company_name: 'Delta', title: 'Data Analyst', remote: false, location: 'United States', url: 'https://www.arbeitnow.com/jobs/4', tags: [] },
  ]});
  assert.equal(raw, 4);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].source, 'arbeitnow');
  assert.equal(jobs[0].verify_first, true);
  assert.equal(jobs[0].source_url, jobs[0].url);
});

test('jobicy: geo verified, apply URL stays on Jobicy', () => {
  const { jobs, nextCursor } = mapJobicyPage({ nextCursor: 'abc', jobs: [
    { companyName: 'Acme', jobTitle: 'Product Designer', jobGeo: 'USA', jobIndustry: ['Creative & Design'], url: 'https://jobicy.com/jobs/1-x' },
    { companyName: 'Beta', jobTitle: 'Software Engineer', jobGeo: 'Europe', jobIndustry: ['Engineering'], url: 'https://jobicy.com/jobs/2-x' },
  ]});
  assert.equal(jobs.length, 1);
  assert.equal(nextCursor, 'abc');
  assert.match(jobs[0].url, /^https:\/\/jobicy\.com\//);
});

test('himalayas: worldwide + US restrictions kept, applicationLink used, guid is credit link', () => {
  const { jobs } = mapHimalayasPage({ jobs: [
    { companyName: 'Acme', title: 'DevOps Engineer', locationRestrictions: [], parentCategories: ['Engineering'], applicationLink: 'https://himalayas.app/companies/acme/jobs/devops?utm_source=api', guid: 'https://himalayas.app/companies/acme/jobs/devops' },
    { companyName: 'Beta', title: 'Software Engineer', locationRestrictions: ['Germany'], parentCategories: ['Engineering'], applicationLink: 'https://himalayas.app/companies/beta/jobs/se', guid: 'https://himalayas.app/companies/beta/jobs/se' },
    { companyName: 'Gamma', title: 'Pharmacist in Charge', locationRestrictions: ['United States'], parentCategories: ['Healthcare'], applicationLink: 'https://himalayas.app/companies/gamma/jobs/pic', guid: 'https://himalayas.app/companies/gamma/jobs/pic' },
  ]});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].url, 'https://himalayas.app/companies/acme/jobs/devops');
  assert.equal(jobs[0].source_url, 'https://himalayas.app/companies/acme/jobs/devops');
});

test('remoteok: legal element skipped, strict US only', () => {
  const { raw, jobs } = mapRemoteOk([
    { legal: 'API Terms of Service: Please link back...', last_updated: 1 },
    { company: 'Acme', position: 'QA Engineer', location: 'US Only', tags: ['qa'], url: 'https://remoteok.com/remote-jobs/1' },
    { company: 'Beta', position: 'Software Engineer', location: '', tags: ['dev'], url: 'https://remoteok.com/remote-jobs/2' },
    { company: 'Gamma', position: 'Software Engineer', location: 'Europe', tags: ['dev'], url: 'https://remoteok.com/remote-jobs/3' },
  ]);
  assert.equal(raw, 3);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].source_name, 'Remote OK');
});

test('malformed bodies throw (source skipped, never half-parsed)', () => {
  assert.throws(() => mapArbeitnowPage({}));
  assert.throws(() => mapJobicyPage(null));
  assert.throws(() => mapHimalayasPage({ jobs: 'nope' }));
  assert.throws(() => mapRemoteOk({}));
});

test('dedupe: company-direct wins, intra-aggregator dupes dropped', () => {
  const job = { company: 'Acme', title: 'Software Engineer', location: 'Remote (USA)', url: 'https://jobicy.com/jobs/1', source: 'jobicy' };
  const direct = { keys: new Set(['acme|software engineer|remote usa']), urls: new Set() };
  const { kept, duplicates } = dedupeJobs([job, { ...job }], direct);
  assert.equal(kept.length, 0);
  assert.equal(duplicates, 2);
  const fresh = dedupeJobs([job, { ...job }], { keys: new Set(), urls: new Set() });
  assert.equal(fresh.kept.length, 1);
  assert.equal(fresh.duplicates, 1);
});
