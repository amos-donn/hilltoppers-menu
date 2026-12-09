// Tests for the status page, the incident banner and the status workflow.
// (a) renders with no data and with the shipped data
// (b) a percentage is never shown without checks behind it
// (c) the banner appears with an open incident, and hides with stale or missing data
// (d) the workflow is valid YAML with a schedule
// (e) every failure class, one incident per outage, incident-covered hours

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { parse as parseYaml } from 'yaml';
import {
  CHECKS,
  bannerHtml,
  buildPayload,
  classifyCheck,
  formatPercent,
  incidentsFor,
  renderStatusHtml,
} from './status-lib.js';

const NOW = new Date('2026-12-09T14:30:00Z');
const AT = '2026-12-09T13:40Z';
const DB_SAID = '{"error":"Ratings are unavailable. Please try again."}';
const LIMIT_SAID =
  '{"error":"D1_ERROR: Requests to this database have exceeded the daily read limit of the free tier"}';

const fileAt = (path) => new URL(`../${path}`, import.meta.url);
const readText = (path) => readFile(fileAt(path), 'utf8');
const readJson = async (path) => JSON.parse(await readText(path));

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

test('(a) renders with no data: no percentage, every hour grey, no incident', () => {
  const page = payloadOf([]);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.equal($('.figure').length, 3);
  assert.equal($('.figure-value.is-none').length, 3, 'every figure says "No reports yet"');
  assert.equal($('tbody tr').length, 30);
  assert.equal($('td.grid-cell').length, 720);
  assert.equal($('td.grid-cell .cell--none').length, 720);
  assert.match($('.incidents').text(), /No incidents reported\./);
  assert.match($('.legend').text(), /Grey: before monitoring started/);
});

test('(b) never shows a percentage without checks behind it', () => {
  assert.equal(formatPercent(0, 0), null);
  assert.equal(formatPercent(0, 6), '0%');

  const $ = cheerio.load(renderStatusHtml(payloadOf([]), NOW));
  assert.doesNotMatch($('.figures').text(), /\d%/, 'no percentage without checks');
  assert.match($('.figures').text(), /no checks made in this window/);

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
  assert.match(incidents[0].evidence, /daily read limit of the free tier/);
});

test('(e) a page that fails while the site answers is its own class', () => {
  const incidents = incidentsFor({ checks: fixtures.pageDown, incidents: [] });
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].class, 'page_down');
  assert.equal(incidents[0].part, 'Pages');
});

test('(e) a missing menu day and missing scores are their own classes', () => {
  const menu = incidentsFor({ checks: fixtures.menuStale, incidents: [] });
  assert.equal(menu.length, 1);
  assert.equal(menu[0].class, 'menu_stale');
  assert.match(menu[0].evidence, /no day for 2026-12-09/);

  const scores = incidentsFor({ checks: fixtures.noScores, incidents: [] });
  assert.equal(scores.length, 1);
  assert.equal(scores[0].class, 'no_ratings');
  assert.match(scores[0].evidence, /none carried a score/);
});

test('slow checks are amber and never an incident', () => {
  const page = payloadOf(fixtures.slow);
  assert.equal(page.incidents.length, 0);
  assert.equal(page.rows[0].cells[13].state, 'amber');
});

test('a rising second sample is an amber trend, not an incident', () => {
  const page = payloadOf(fixtures.trend);
  assert.equal(page.incidents.length, 0);
  assert.equal(page.rows[0].cells[13].state, 'amber');
  assert.match(page.notes.trend, /GET \/api\/stats took 120 ms, then 900 ms/);

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  assert.match($('.grid-wrap').text(), /Slow trend on the last run/);
});

test('(a) the shipped data shows one open incident and today as it really was', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.equal(page.incidents.length, 1, 'one incident per outage');
  const text = $('.incident').text();
  assert.match(text, /Ratings database refused reads/);
  assert.match(text, /Account ·/);
  assert.match(text, /ongoing/);

  const today = page.rows[0];
  assert.equal(today.day, '2026-12-09');
  assert.match(today.cells[13].state, /red/);
});

test('(e) an hour inside a recorded incident is red, not grey', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const today = page.rows[0];

  // The checks start at 13:40, but the incident starts at 07:05: the hours it
  // covers must show its colour.
  for (const hour of [7, 8, 9, 10, 11, 12]) {
    assert.equal(today.cells[hour].state, 'red', `hour ${hour} is covered by the incident`);
    assert.match(today.cells[hour].note, /covered by an incident/);
  }
  assert.equal(today.cells[6].state, 'none', 'hour 06 is before the incident and before monitoring');
});

test('(e) grey is only used before the first run, or for hours that have not happened', () => {
  const page = payloadOf(fixtures.healthy);
  const today = page.rows[0];

  assert.equal(today.cells[6].state, 'none');
  assert.match(today.cells[6].note, /before monitoring started/);
  assert.equal(today.cells[13].state, 'green');
  assert.equal(today.cells[14].state, 'amber', 'monitoring is running, so a gap is amber, not grey');
  assert.match(today.cells[14].note, /no check landed/);
  assert.equal(today.cells[20].state, 'none', 'a future hour is not a missed check');
  assert.match(today.cells[20].note, /not yet/);

  for (const row of page.rows.slice(1)) {
    for (const cell of row.cells) {
      assert.equal(cell.state, 'none', 'every earlier day predates the monitor');
    }
  }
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

test('(c) the banner hides with stale, missing or broken data', () => {
  const fresh = { lastCheckAt: '2026-12-09T14:00Z', open: { title: 'x', short: 'x' } };
  assert.notEqual(bannerHtml(fresh, NOW), '');

  const stale = { lastCheckAt: '2026-12-09T13:44Z', open: { title: 'x', short: 'x' } };
  assert.equal(bannerHtml(stale, NOW), '', '46 minutes old is stale');

  assert.equal(bannerHtml(null, NOW), '');
  assert.equal(bannerHtml(undefined, NOW), '');
  assert.equal(bannerHtml({}, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T14:00Z', open: null }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: 'nope', open: { title: 'x' } }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T15:00Z', open: { title: 'x' } }, NOW), '');
});

test('(c) every page loads the banner script', async () => {
  for (const page of ['index.html', 'polls.html', 'dashboard.html', 'status.html']) {
    const html = await readText(page);
    assert.match(html, /status-banner\.js/, `${page} must load the incident banner`);
  }
});

test('status.html reads only the small page file, never the Worker', async () => {
  const html = await readText('status.html');
  assert.match(html, /status-page\.json/);
  assert.doesNotMatch(html, /workers\.dev/);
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

test('the shipped files agree with each other and hold only real checks', async () => {
  const data = await readJson('status-data.json');
  const page = await readJson('status-page.json');
  const derived = buildPayload(data, new Date(page.generatedAt));

  assert.ok(data.checks.length > 0);
  for (const check of data.checks) {
    assert.ok(Number.isFinite(Date.parse(check.at)), `${check.name} has a UTC time`);
    assert.ok(Number.isFinite(check.ms), `${check.name} has a duration`);
  }

  assert.equal(page.rows.length, 30);
  assert.equal(page.rows[0].cells.length, 24);
  assert.equal(page.incidents.length, derived.incidents.length);
  assert.deepEqual(
    page.incidents.map((incident) => incident.class),
    derived.incidents.map((incident) => incident.class)
  );

  assert.equal(data.incidents.length, 1);
  assert.equal(data.incidents[0].source, 'backfill');
  assert.equal(data.incidents[0].class, 'd1_read_limit');
});
