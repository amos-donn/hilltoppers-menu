// Tests for the status page, the incident banner and the status workflow.
// (a) the day grid, uptime and the honesty line
// (b) a percentage is never shown without checks behind it
// (c) the banner on the other pages, and its staleness rule
// (d) the workflow is valid YAML with a schedule
// (e) every failure class, and one incident per outage

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { parse as parseYaml } from 'yaml';
import {
  ARCHIVE_START,
  CHECKS,
  bannerHtml,
  buildPayload,
  classifyCheck,
  formatPercent,
  formatUptime,
  incidentsFor,
  renderStatusHtml,
} from './status-lib.js';

const NOW = new Date('2026-12-09T14:30:00Z');
const TODAY = '2026-12-09';
const AT = '2026-12-09T13:40Z';
const DB_SAID = '{"error":"Ratings are unavailable. Please try again."}';
const LIMIT_SAID =
  '{"error":"D1_ERROR: Requests to this database have exceeded the daily read limit of the free tier"}';

const fileAt = (path) => new URL(`../${path}`, import.meta.url);
const readText = (path) => readFile(fileAt(path), 'utf8');
const readJson = async (path) => JSON.parse(await readText(path));

const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;

const ROUTES = CHECKS.filter((c) => c.kind === 'http' && c.group === 'ratings').map((c) => c.name);

function run(overrides = {}, at = AT) {
  return CHECKS.map((def) => ({
    name: def.name,
    at,
    ok: true,
    status: 200,
    ms: 120,
    ...(overrides[def.name] || {}),
  }));
}

const runOn = (day, overrides = {}) => run(overrides, `${day}T10:00Z`);

const failAll = (names, fields) =>
  Object.fromEntries(names.map((name) => [name, { ok: false, ...fields }]));

const fixtures = {
  healthy: run(),
  ratingsDown: run(failAll(ROUTES, { status: 503, body: DB_SAID })),
  readLimit: run(failAll(ROUTES, { status: 503, body: LIMIT_SAID })),
  workerGone: run(failAll(ROUTES, { status: 0, body: 'fetch failed' })),
  siteDown: run({ site: { ok: false, status: 0, body: 'fetch failed' } }),
  pageDown: run({ 'polls-page': { ok: false, status: 500, body: 'Internal error' } }),
  menuStale: run({
    'menu-fresh': { ok: false, status: 0, content: true, detail: 'menu-all.json has no day for 2026-12-09' },
  }),
  noScores: run({
    'ratings-present': {
      ok: false,
      status: 200,
      content: true,
      detail: '9 dishes came back, none carried a score',
    },
  }),
  slow: run(Object.fromEntries(CHECKS.map((c) => [c.name, { ms: 4200 }]))),
  trend: run({ stats: { ms: 120 }, 'stats-again': { ms: 900 } }),
};

const payloadOf = (checks, incidents = [], now = NOW) =>
  buildPayload({ schema: 2, checks, incidents }, now);

test('(a) the page draws one row per day from the archive start to today', () => {
  const page = payloadOf([]);
  assert.equal(page.rows.length, daysBetween(ARCHIVE_START, TODAY));
  assert.equal(page.rows[0].day, TODAY, 'newest day first');
  assert.equal(page.rows[page.rows.length - 1].day, ARCHIVE_START);

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  assert.equal($('.row').length, page.rows.length);
  assert.equal($('.row-bars').first().children('.bar').length, 24, 'one bar per hour');
  assert.match($('.banner').attr('class'), /banner--ok/);
  assert.match($('.banner').text(), /All systems operational/);
});

test('(a) a past day with no checks is green and shows no percentage', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const yesterday = page.rows.find((row) => row.day === '2026-12-08');

  assert.ok(yesterday, 'the day before the first run is in the grid');
  assert.equal(yesterday.made, 0);
  assert.equal(yesterday.failed, 0);
  assert.equal(yesterday.uptime, null, 'no percentage without checks');
  assert.equal(yesterday.state, 'ok', 'green, because no incident was recorded');
  assert.ok(yesterday.cells.every((cell) => cell.state === 'green'));

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const row = $('.row').filter((i, el) => $(el).find('.row-day').text() === '08 Dec');
  assert.equal(row.length, 1);
  assert.equal(row.find('.row-uptime').length, 0, 'no uptime text on a day with no checks');
  assert.match(row.find('.row-icon').attr('class'), /row-icon--ok/);
  assert.match(row.find('.bar').first().attr('title'), /no incident recorded/);
});

test('(a) a day with checks shows its real uptime and the failure', () => {
  const page = payloadOf(runOn('2026-12-08', { stats: { ok: false, status: 503, body: DB_SAID } }));
  const day = page.rows.find((row) => row.day === '2026-12-08');

  assert.equal(day.made, 13);
  assert.equal(day.failed, 1);
  assert.equal(day.state, 'bad');
  assert.equal(formatUptime(day.made, day.failed), '92.3% uptime');

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const row = $('.row').filter((i, el) => $(el).find('.row-day').text() === '08 Dec');
  assert.match(row.text(), /92\.3% uptime/);
  assert.match(row.find('.row-icon').attr('class'), /row-icon--bad/);
  assert.match(row.find('.bar').eq(10).attr('class'), /bar--red/, 'the hour of the failure is red');
  assert.match(row.find('.bar').eq(9).attr('class'), /bar--green/);
  assert.match(row.find('.bar').eq(23).attr('class'), /bar--red/, 'the open incident still covers the day');
});

test('(a) an open incident shows red at the top and in the grid', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.match($('.banner').attr('class'), /banner--bad/);
  assert.match($('.banner-title').text(), /Ratings database refused reads/);
  assert.match($('.banner-sub').text(), /Account · started about 09 Dec 07:05 UTC · ongoing/);

  const today = page.rows[0];
  for (const hour of [7, 8, 9, 10, 11, 12]) {
    assert.equal(today.cells[hour].state, 'red', `hour ${hour} is covered by the incident`);
  }
  assert.ok($('.bar--red').length >= 7, 'the incident is red in the grid');
});

test('(a) the tooltip and the one honesty line are there', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.equal($('.honesty').length, 1, 'one honesty line, not one per row');
  assert.equal(
    $('.honesty').text(),
    'Before 9 December 2026 we did not check every hour. A green day means no incident was recorded.'
  );

  const titles = $('.bar').map((i, el) => $(el).attr('title')).get();
  assert.ok(titles.some((title) => /no incident recorded/.test(title)));
  assert.ok(titles.some((title) => /covered by an incident/.test(title)));
  assert.ok(titles.some((title) => /^2026-12-09 13:00 UTC — /.test(title)));
});

test('(a) a future hour stays empty, never green', () => {
  const page = payloadOf(fixtures.healthy);
  const today = page.rows[0];

  assert.equal(today.cells[23].state, 'later');
  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const row = $('.row').first();
  assert.equal(row.find('.bar--later').length, 9, '15:00 to 23:00 have not happened');
});

test('(b) never shows a percentage without checks behind it', () => {
  assert.equal(formatPercent(0, 0), null);
  assert.equal(formatPercent(0, 6), '0%');
  assert.equal(formatUptime(0, 0), '');

  const $ = cheerio.load(renderStatusHtml(payloadOf([]), NOW));
  assert.doesNotMatch($('.figures').text(), /\d%/, 'no percentage without checks');
  assert.match($('.figures').text(), /no checks made in this window/);
  assert.equal($('.row-uptime').length, 0);

  const ok = cheerio.load(renderStatusHtml(payloadOf(fixtures.healthy), NOW));
  assert.match(ok('.figure').eq(0).text(), /0%/);
  assert.match(ok('.figure').eq(0).text(), /0 failed of 13 checks/);
});

test('(e) every class is read from the recorded facts, never assumed', () => {
  const byName = (fixture, name) => fixture.find((check) => check.name === name);

  assert.equal(classifyCheck(byName(fixtures.siteDown, 'site')), 'site_down');
  assert.equal(classifyCheck(byName(fixtures.pageDown, 'polls-page')), 'page_down');
  assert.equal(classifyCheck(byName(fixtures.workerGone, 'stats')), 'worker_down');
  assert.equal(classifyCheck(byName(fixtures.ratingsDown, 'stats')), 'd1_error');
  assert.equal(classifyCheck(byName(fixtures.readLimit, 'stats')), 'd1_read_limit');
  assert.equal(classifyCheck(byName(fixtures.menuStale, 'menu-fresh')), 'menu_stale');
  assert.equal(classifyCheck(byName(fixtures.noScores, 'ratings-present')), 'no_ratings');
  assert.equal(classifyCheck(byName(fixtures.slow, 'site')), 'slow');
  assert.equal(classifyCheck(byName(fixtures.healthy, 'site')), null);
});

test('(e) one incident per outage across several failed routes', () => {
  const incidents = incidentsFor({ checks: fixtures.ratingsDown, incidents: [] });
  assert.equal(incidents.length, 1, 'eight failed routes are one incident');
  assert.equal(incidents[0].class, 'd1_error');
  assert.equal(incidents[0].part, 'Ratings database');
  assert.match(incidents[0].evidence, /GET \/api\/stats returned 503/);
  assert.match(incidents[0].meaning, /Ratings are unavailable/, 'says what the route said');
});

test('(e) the free-tier text raises one account incident, not one per route', () => {
  const incidents = incidentsFor({ checks: fixtures.readLimit, incidents: [] });
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].class, 'd1_read_limit');
  assert.equal(incidents[0].part, 'Account');
  assert.match(incidents[0].title, /over the free daily read limit/i);
  assert.match(incidents[0].meaning, /07:00 pm local time/);
});

test('(e) a page, a missing menu day and missing scores are their own classes', () => {
  const page = incidentsFor({ checks: fixtures.pageDown, incidents: [] });
  assert.equal(page[0].class, 'page_down');
  assert.equal(page[0].part, 'Pages');

  const menu = incidentsFor({ checks: fixtures.menuStale, incidents: [] });
  assert.equal(menu[0].class, 'menu_stale');
  assert.match(menu[0].evidence, /no day for 2026-12-09/);

  const scores = incidentsFor({ checks: fixtures.noScores, incidents: [] });
  assert.equal(scores[0].class, 'no_ratings');
  assert.match(scores[0].evidence, /none carried a score/);
});

test('slow checks are amber and never an incident', () => {
  const page = payloadOf(fixtures.slow);
  assert.equal(page.incidents.length, 0);
  assert.equal(page.rows[0].cells[13].state, 'amber');

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  assert.equal($('.bar--amber').length, 1);
  assert.match($('.banner').attr('class'), /banner--ok/);
});

test('a rising second sample is an amber trend, not an incident', () => {
  const page = payloadOf(fixtures.trend);
  assert.equal(page.incidents.length, 0);
  assert.match(page.notes.trend, /GET \/api\/stats took 120 ms, then 900 ms/);

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  assert.match($('.history').text(), /Slow trend on the last run/);
});

test('(c) the banner appears for a fresh open incident, first in the body, linking to /status', async () => {
  const now = await readJson('status-now.json');
  const html = bannerHtml(now, NOW);
  assert.match(html, /class="incident-banner"/);
  assert.match(html, /href="\.\/status"/);
  assert.match(html, /Ratings database refused reads/);

  const $ = cheerio.load(`<html><body>${html}<div id="menu">menu</div></body></html>`);
  assert.equal($('body').children().first().attr('class'), 'incident-banner');
});

test('(c) the banner hides with stale, missing or broken data', () => {
  const fresh = { lastCheckAt: '2026-12-09T14:00Z', open: { title: 'x', short: 'x' } };
  assert.notEqual(bannerHtml(fresh, NOW), '');

  const stale = { lastCheckAt: '2026-12-09T13:44Z', open: { title: 'x', short: 'x' } };
  assert.equal(bannerHtml(stale, NOW), '', '46 minutes old is stale');

  assert.equal(bannerHtml(null, NOW), '');
  assert.equal(bannerHtml({}, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T14:00Z', open: null }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: 'nope', open: { title: 'x' } }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T15:00Z', open: { title: 'x' } }, NOW), '');
});

test('(c) the thin banner stays on the other pages, and /status uses the wide card', async () => {
  for (const page of ['index.html', 'polls.html', 'dashboard.html']) {
    const html = await readText(page);
    assert.match(html, /status-banner\.js/, `${page} must load the incident banner`);
  }

  const status = await readText('status.html');
  assert.doesNotMatch(status, /status-banner\.js/, 'no second red bar above the wide card');
  assert.match(status, /status-page\.json/);
  assert.doesNotMatch(status, /workers\.dev/);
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
  assert.equal(doc.permissions.contents, 'write');
  assert.ok(Array.isArray(doc.jobs.check.steps) && doc.jobs.check.steps.length > 0);
  assert.doesNotMatch(text, /secrets\./, 'no secret is read');
});

test('the shipped files agree with each other and hold only real checks', async () => {
  const data = await readJson('status-data.json');
  const page = await readJson('status-page.json');
  const derived = buildPayload(data, new Date(page.generatedAt));

  assert.ok(data.checks.length > 0);
  for (const check of data.checks) {
    assert.ok(Number.isFinite(Date.parse(check.at)), `${check.name} has a UTC time`);
    assert.ok(Number.isFinite(check.ms), `${check.name} has a duration`);
  }

  assert.equal(page.rows.length, derived.rows.length);
  assert.equal(page.rows.length, daysBetween(ARCHIVE_START, page.rows[0].day));
  assert.deepEqual(
    page.incidents.map((incident) => incident.class),
    derived.incidents.map((incident) => incident.class)
  );

  assert.equal(data.incidents.length, 1);
  assert.equal(data.incidents[0].source, 'backfill');
  assert.equal(data.incidents[0].class, 'd1_read_limit');
});
