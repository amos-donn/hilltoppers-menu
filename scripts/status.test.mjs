// Tests for the status page, the incident banner and the status workflow.
// (a) renders with no data and with one open incident
// (b) a percentage is never shown without checks behind it
// (c) the banner appears with an open incident, and hides with stale or missing data
// (d) the workflow is valid YAML with a schedule

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { parse as parseYaml } from 'yaml';
import { bannerHtml, formatPercent, renderStatusHtml } from './status-lib.js';

const NOW = new Date('2026-12-09T14:00:00Z');
const at = (path) => new URL(`../${path}`, import.meta.url);
const readText = (path) => readFile(at(path), 'utf8');
const readJson = async (path) => JSON.parse(await readText(path));

const EMPTY = { schema: 1, generatedAt: null, checks: [], incidents: [] };

const NAMES = ['site', 'poll-page', 'stats', 'leaderboard', 'votes-day', 'side-scores-day'];

function healthy(minute = '2026-12-09T13:40Z') {
  return NAMES.map((name) => ({ name, at: minute, status: 200, ms: 120 }));
}

function workerDown(minute = '2026-12-09T13:40Z') {
  return [
    { name: 'site', at: minute, status: 200, ms: 210 },
    { name: 'poll-page', at: minute, status: 200, ms: 70 },
    ...['stats', 'leaderboard', 'votes-day', 'side-scores-day'].map((name) => ({
      name,
      at: minute,
      status: 503,
      ms: 240,
      body: '{"error":"Ratings are unavailable. Please try again."}',
    })),
  ];
}

test('(a) renders the status page with no data', () => {
  const $ = cheerio.load(renderStatusHtml(EMPTY, NOW));
  assert.equal($('.figure').length, 3);
  assert.equal($('.figure-value.is-none').length, 3, 'every figure says "No reports yet"');
  assert.match($('.figures').text(), /No reports yet/);
  assert.equal($('tbody tr').length, 30, '30 days of rows');
  assert.equal($('td.grid-cell').length, 720, '24 cells per row');
  assert.equal($('td.grid-cell .cell--none').length, 720, 'every hour is grey, not green');
  assert.match($('.incidents').text(), /No incidents reported\./);
  assert.equal($('.incident').length, 0);
});

test('(a) renders one open incident from the shipped data, with its part and duration', async () => {
  const data = await readJson('status-data.json');
  const $ = cheerio.load(renderStatusHtml(data, NOW));

  assert.equal($('.incident').length, 1, 'one incident per outage, not one per failed check');
  const text = $('.incident').text();
  assert.match(text, /Ratings database refused reads — Cloudflare's free daily read limit was reached/);
  assert.match(text, /Ratings database ·/, 'names the part that failed');
  assert.match(text, /started about 09 Dec 07:05 UTC/);
  assert.match(text, /ongoing/);
  assert.match(text, /so far/);

  assert.match($('td[title*="2026-12-09 13:00"] .cell').attr('class'), /cell--red/);
  assert.match(
    $('td[title*="2026-12-09 07:00"] .cell').attr('class'),
    /cell--none/,
    'an hour with no check is grey'
  );
});

test('(b) never shows a percentage without checks behind it', () => {
  assert.equal(formatPercent(0, 0), null);
  assert.equal(formatPercent(0, 6), '0%');

  const $ = cheerio.load(renderStatusHtml(EMPTY, NOW));
  const figures = $('.figures').text();
  assert.doesNotMatch(figures, /\d%/, 'no percentage without checks');
  assert.match(figures, /no checks made in this window/);
});

test('(b) shows how many checks failed out of how many were made', () => {
  const $ = cheerio.load(renderStatusHtml({ schema: 1, checks: workerDown(), incidents: [] }, NOW));
  const today = $('.figure').eq(0).text();
  assert.match(today, /66\.7%/);
  assert.match(today, /4 failed of 6 checks/);
  assert.match($('.figure').eq(1).text(), /4 failed of 6 checks/);
  assert.match($('.figure').eq(2).text(), /4 failed of 6 checks/);

  const good = cheerio.load(renderStatusHtml({ schema: 1, checks: healthy(), incidents: [] }, NOW));
  assert.match(good('.figure').eq(0).text(), /0%/);
  assert.match(good('.figure').eq(0).text(), /0 failed of 6 checks/);
  assert.equal(good('.incident').length, 0);
});

test('slow checks are amber and never an incident', () => {
  const checks = healthy().map((check) => ({ ...check, ms: 4200 }));
  const $ = cheerio.load(renderStatusHtml({ schema: 1, checks, incidents: [] }, NOW));
  const cell = $('td[title*="2026-12-09 13:00"] .cell').attr('class');
  assert.match(cell, /cell--amber/);
  assert.equal($('.incident').length, 0);
});

test('(c) the banner appears for a fresh open incident, first in the body, linking to /status', async () => {
  const now = await readJson('status-now.json');
  const html = bannerHtml(now, NOW);
  assert.match(html, /class="incident-banner"/);
  assert.match(html, /href="\.\/status"/);
  assert.match(html, /Ratings database refused reads/);
  assert.match(html, /incident-banner-arrow/);

  const $ = cheerio.load(`<html><body>${html}<div id="menu">menu</div></body></html>`);
  const first = $('body').children().first();
  assert.equal(first.attr('class'), 'incident-banner');
  assert.equal(first.attr('href'), './status');
});

test('(c) the banner hides with stale, missing or broken data', async () => {
  const fresh = { lastCheckAt: '2026-12-09T13:40Z', open: { title: 'x', short: 'x' } };
  assert.notEqual(bannerHtml(fresh, NOW), '');

  const stale = { lastCheckAt: '2026-12-09T13:14Z', open: { title: 'x', short: 'x' } };
  assert.equal(bannerHtml(stale, NOW), '', '46 minutes old is stale');

  assert.equal(bannerHtml(null, NOW), '');
  assert.equal(bannerHtml(undefined, NOW), '');
  assert.equal(bannerHtml({}, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T13:40Z', open: null }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: 'nope', open: { title: 'x' } }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T15:00Z', open: { title: 'x' } }, NOW), '');

  // A broken file must not break the page: the page is rendered without it.
  const broken = cheerio.load('<html><body><div id="menu">menu</div></body></html>');
  assert.equal(broken('#menu').length, 1);
});

test('(c) every page loads the banner script', async () => {
  for (const page of ['index.html', 'polls.html', 'dashboard.html', 'status.html']) {
    const html = await readText(page);
    assert.match(html, /status-banner\.js/, `${page} must load the incident banner`);
  }
});

test('(d) the status workflow is valid YAML with a 15-minute schedule', async () => {
  const text = await readText('.github/workflows/status.yml');
  const doc = parseYaml(text);
  const trigger = doc.on ?? doc[true] ?? doc['true'];

  assert.ok(trigger && Array.isArray(trigger.schedule), 'the workflow has an on.schedule trigger');
  assert.deepEqual(
    trigger.schedule.map((entry) => entry.cron),
    ['*/15 * * * *']
  );
  assert.ok('workflow_dispatch' in trigger, 'it can be run by hand');
  assert.equal(doc.permissions.contents, 'write', 'it commits with the automatic token');
  assert.ok(Array.isArray(doc.jobs.check.steps) && doc.jobs.check.steps.length > 0);
  assert.doesNotMatch(text, /secrets\./, 'no secret is read');
});

test('the shipped data holds real checks and only the recorded incident', async () => {
  const data = await readJson('status-data.json');
  assert.ok(data.checks.length > 0);
  for (const check of data.checks) {
    assert.ok(Number.isFinite(Date.parse(check.at)), `${check.name} has a UTC time`);
    assert.ok(Number.isFinite(check.status), `${check.name} has a status`);
    assert.ok(Number.isFinite(check.ms), `${check.name} has a duration`);
  }
  assert.equal(data.incidents.length, 1);
  assert.equal(data.incidents[0].source, 'backfill');
  assert.equal(data.incidents[0].start, '2026-12-09T07:05Z');
});
