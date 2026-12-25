// Tests for the status page, the incident banner and the status workflow.
// (a) the day grid, uptime and the honesty line
// (b) a percentage is never shown without checks behind it
// (c) the banner on the other pages, and its staleness rule
// (d) the checks do not depend on GitHub's schedule any more
// (e) every failure class, and one incident per outage
// (g) one Worker tick folds into the page file without losing history

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as cheerio from 'cheerio';
import { parse as parseYaml } from 'yaml';
import {
  ARCHIVE_START,
  ASSET_VERSION,
  CHECKS,
  CLASSES,
  RUN_ROWS,
  STALE_MS,
  bannerHtml,
  buildPayload,
  advanceStatus,
  classifyCheck,
  formatPercent,
  formatUptime,
  hourCard,
  hourLabel,
  incidentSpan,
  inMenuRollover,
  schoolDayStartMs,
  incidentsFor,
  incidentsInHour,
  renderStatusHtml,
  staleInfo,
} from './status-lib.js';

const NOW = new Date('2026-12-09T14:30:00Z');
const TODAY = '2026-12-09';
const AT = '2026-12-09T14:20Z';
const DB_SAID = '{"error":"Ratings are unavailable. Please try again."}';
const LIMIT_SAID =
  '{"error":"D1_ERROR: Requests to this database have exceeded the daily read limit of the free tier"}';

const fileAt = (path) => new URL(`../${path}`, import.meta.url);
const readText = (path) => readFile(fileAt(path), 'utf8');
const readJson = async (path) => JSON.parse(await readText(path));

const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;

// Every check one run makes, by name. The menu-file probe answers two checks,
// so the list is longer than the definition table.
const NAMES = CHECKS.flatMap((def) => def.names || [def.name]);
const RUN_LENGTH = NAMES.length;

const ROUTES = CHECKS.filter((c) => c.kind === 'route').map((c) => c.name);

const DEF_OF = new Map(CHECKS.flatMap((def) => (def.names || [def.name]).map((name) => [name, def])));

function run(overrides = {}, at = AT) {
  return NAMES.map((name) => ({
    name,
    at,
    ok: true,
    status: 200,
    ms: 120,
    confirmed: true,
    ...((DEF_OF.get(name) || {}).pages ? { pages: DEF_OF.get(name).pages } : {}),
    ...(overrides[name] || {}),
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
  slow: run(Object.fromEntries(CHECKS.map((c) => [c.name, { ms: 6200 }]))),
  trend: run({ stats: { ms: 120 }, 'stats-again': { ms: 900 } }),
};

const payloadOf = (checks, incidents = [], now = NOW) =>
  buildPayload({ schema: 2, checks, incidents }, now);

// The open incident the banner shows, written out so the test does not depend
// on what the live file says today.
const OPEN = {
  id: '2026-12-09T07:05Z-ratings',
  title: 'Ratings database refused reads',
  short: 'Ratings database refused reads',
  part: 'Account',
  start: '2026-12-09T07:05Z',
};

test('(a) the page draws one row per day from the archive start to today', () => {
  const page = payloadOf(fixtures.healthy);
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
  assert.match(row.find('.bar').first().attr('aria-label'), /All checks passed/);
});

test('(a) a day with checks shows its real uptime and the failure', () => {
  const page = payloadOf(runOn('2026-12-08', { stats: { ok: false, status: 503, body: DB_SAID } }));
  const day = page.rows.find((row) => row.day === '2026-12-08');

  assert.equal(day.made, RUN_LENGTH);
  assert.equal(day.failed, 1);
  assert.equal(day.state, 'bad');
  assert.equal(formatUptime(day.made, day.failed), '94.4% uptime');

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const row = $('.row').filter((i, el) => $(el).find('.row-day').text() === '08 Dec');
  assert.match(row.text(), /94\.4% uptime/);
  assert.match(row.find('.row-icon').attr('class'), /row-icon--bad/);
  assert.match(row.find('.bar').eq(10).attr('class'), /bar--red/, 'the hour of the failure is red');
  assert.match(row.find('.bar').eq(10).attr('aria-label'), /Failed checks/, 'and it says so');
  assert.match(row.find('.bar').eq(9).attr('class'), /bar--green/);
  assert.match(row.find('.bar').eq(23).attr('class'), /bar--red/, 'the open incident still covers the day');
});

test('(a) an open incident shows red at the top and in the grid', () => {
  const data = {
    checks: [...run({}, '2026-12-09T09:00Z'), ...run(failAll(ROUTES, { status: 503, body: LIMIT_SAID }), '2026-12-09T09:00Z')],
    incidents: [],
  };
  const now = new Date('2026-12-09T09:20:00Z');
  const page = buildPayload(data, now);
  const $ = cheerio.load(renderStatusHtml(page, now));

  assert.match($('.banner').attr('class'), /banner--bad/);
  assert.match($('.banner-title').text(), /free daily read limit/);
  assert.match($('.banner-sub').text(), /Account · started 09 Dec 09:00 UTC · ongoing 20m/);
  assert.equal($('.banner-note').length, 0, 'fresh data adds no note');

  const today = page.rows[0];
  assert.equal(today.cells[8].state, 'green', 'before the incident');
  assert.equal(today.cells[9].state, 'red', 'the hour of the failure');
  assert.equal(today.cells[10].state, 'later', 'an hour that has not happened is not red either');

  // Later the same morning the open incident covers every hour after its start.
  const midday = buildPayload(data, new Date('2026-12-09T12:20:00Z'));
  for (const hour of [10, 11, 12]) {
    assert.equal(midday.rows[0].cells[hour].state, 'red', `hour ${hour} is covered by the incident`);
  }
});

test('(a) every bar carries the card as its own label, and the grid is not hidden', async () => {
  const data = await readJson('status-data.json');
  const page = buildPayload(data, NOW);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.equal($('.honesty').length, 1, 'one honesty line, not one per row');
  assert.equal(
    $('.honesty').text(),
    'Before 9 December 2026 we did not check every hour. A green day means no incident was recorded.'
  );

  const labels = $('.bar').map((i, el) => $(el).attr('aria-label')).get();
  assert.equal(labels.length, $('.bar').length, 'every bar has a label');
  assert.ok(
    labels.every((label) => /^\w{3} \d{1,2} \w{3}, \d{2}:00–\d{2}:00 UTC\. /.test(label)),
    'each label starts with the day and the hour it stands for'
  );
  assert.ok(labels.some((label) => /All checks passed/.test(label)));
  assert.ok(labels.some((label) => /No incidents reported/.test(label)));
  assert.ok(labels.some((label) => /Wed 09 Dec, 13:00–14:00 UTC/.test(label)), 'the label names its hour');
  assert.equal($('.bar[title]').length, 0, 'no native tooltip sits over the card');
  assert.equal($('.row-bars[aria-hidden]').length, 0, 'a reader can reach every bar');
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
  assert.match(ok('.figure').eq(0).text(), new RegExp(`0 failed of ${RUN_LENGTH} checks`));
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
  assert.match(incidents[0].evidence, /GET \/api\/\w+ returned 503/);
  assert.match(incidents[0].evidence, /Ratings are unavailable/, 'says what the route said');
});

test('(e) the free-tier text raises one account incident, not one per route', () => {
  const incidents = incidentsFor({ checks: fixtures.readLimit, incidents: [] });
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].class, 'd1_read_limit');
  assert.equal(incidents[0].part, 'Account');
  assert.match(incidents[0].title, /free daily read limit/i);
  // The clear time is on the page the visitor reads, in their own clock.
  const shown = payloadOf(fixtures.readLimit).incidents[0];
  assert.match(shown.next, /7:00 pm local time \(00:00 UTC\)/);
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

test('(l) the daily menu rollover is pending, not an incident, inside its window', () => {
  const rolloverAt = '2026-12-18T05:00Z';
  const nowMs = Date.parse('2026-12-18T05:00:00Z');
  const now = new Date(nowMs);
  assert.equal(schoolDayStartMs(nowMs), nowMs, 'the hall midnight is 05:00Z in December');
  assert.equal(inMenuRollover(nowMs), true);
  assert.equal(inMenuRollover(Date.parse('2026-12-18T04:59:00Z')), false);
  assert.equal(inMenuRollover(Date.parse('2026-12-18T06:29:00Z')), true);
  assert.equal(inMenuRollover(Date.parse('2026-12-18T06:30:00Z')), false);

  const checks = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-18',
      },
      'menu-day': {
        ok: false,
        status: 200,
        content: true,
        reason: 'bad_shape',
        detail: 'GET /api/menu/day answered 200 but the menu has no day for 2026-12-18',
      },
    },
    rolloverAt
  );
  const page = payloadOf(checks, [], now);
  assert.equal(page.incidents.length, 0, 'the rollover opens no menu or ratings incident');
  assert.equal(page.open, null);
  assert.equal(bannerHtml(page, now, 'menu'), '', 'no false alarm bar at rollover');
});

test('(l) the same stale menu outside the rollover window is still red, and other bad shapes stay red', () => {
  const stale = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-18',
      },
      'menu-day': {
        ok: false,
        status: 200,
        content: true,
        reason: 'bad_shape',
        detail: 'GET /api/menu/day answered 200 but the menu has no day for 2026-12-18',
      },
    },
    '2026-12-18T06:30Z'
  );
  const red = payloadOf(stale, [], new Date('2026-12-18T06:30:00Z'));
  assert.deepEqual(
    red.incidents.map((incident) => incident.class).sort(),
    ['bad_shape', 'menu_stale'],
    'after the window the stale menu is a real incident again'
  );

  const otherShape = run(
    {
      stats: {
        ok: false,
        status: 200,
        content: true,
        reason: 'bad_shape',
        detail: 'GET /api/stats answered 200 but no totalRatings',
      },
    },
    '2026-12-18T05:00Z'
  );
  const other = payloadOf(otherShape, [], new Date('2026-12-18T05:00:00Z'));
  assert.equal(other.incidents.length, 1);
  assert.equal(other.incidents[0].class, 'bad_shape', 'another bad_shape is not suppressed at rollover');
});

test('(l) a menu already stale before the rollover keeps its open incident', () => {
  const before = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-17',
      },
    },
    '2026-12-18T04:55Z'
  );
  const atRollover = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-18',
      },
    },
    '2026-12-18T05:00Z'
  );
  const page = payloadOf([...before, ...atRollover], [], new Date('2026-12-18T05:00:00Z'));
  const open = page.incidents.find((incident) => incident.class === 'menu_stale' && !incident.end);
  assert.ok(open, 'the earlier incident stays open through the rollover');
  assert.equal(open.start, '2026-12-18T04:55Z');
});

test('(l) a rollover wait is pending in the hour and day counts, not a red hour', () => {
  const rolloverAt = '2026-12-18T05:00Z';
  const now = new Date('2026-12-18T05:01:00Z');
  const checks = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-18',
        rollover: true,
        confirmed: false,
      },
      'menu-day': {
        ok: false,
        status: 200,
        content: true,
        reason: 'bad_shape',
        detail: 'GET /api/menu/day answered 200 but the menu has no day for 2026-12-18',
        rollover: true,
        confirmed: false,
      },
    },
    rolloverAt
  );
  const page = payloadOf(checks, [], now);
  assert.equal(page.rows[0].failed, 0, 'the pending rollover does not count as failed');
  assert.equal(page.rows[0].hard, 0, 'nor as a hard failure');
  assert.equal(page.rows[0].cells[5].state, 'green', 'the 05:00Z hour stays green');
  assert.equal(page.rows[0].state, 'ok');
  assert.equal(page.windows[0].failed, 0);
  assert.equal(page.incidents.length, 0);

  const base = payloadOf(run({}, '2026-12-18T04:55Z'), [], new Date('2026-12-18T04:55:00Z'));
  const next = advanceStatus(base, { at: rolloverAt, checks }, now);
  const today = next.rows.find((row) => row.day === '2026-12-18');
  assert.equal(today.failed, 0, 'the live tick bucket drops the pending failure');
  assert.equal(today.hard, 0);
  assert.equal(today.cells[5].state, 'green');
  assert.equal(next.hours['2026-12-18T05'].failed, 0);
  assert.equal(next.incidents.length, 0);
});

test('(l) a real fault inside the rollover window still goes red and opens an incident', () => {
  const rolloverAt = '2026-12-18T05:00Z';
  const now = new Date('2026-12-18T05:01:00Z');
  const checks = run(
    {
      'menu-fresh': {
        ok: false,
        status: 200,
        content: true,
        reason: 'menu_stale',
        detail: 'menu-all.json has no day for 2026-12-18',
        rollover: false,
      },
      stats: { ok: false, status: 500, body: 'Internal error' },
    },
    rolloverAt
  );
  const page = payloadOf(checks, [], now);
  assert.equal(page.rows[0].failed, 2, 'the stale menu and the 500 both count');
  assert.equal(page.rows[0].hard, 2);
  assert.equal(page.rows[0].cells[5].state, 'red');
  assert.equal(page.rows[0].state, 'bad');
  assert.deepEqual(
    page.incidents.map((incident) => incident.class).sort(),
    ['d1_error', 'menu_stale'],
    'a real fault opens its incidents at the rollover too'
  );

  const base = payloadOf(run({}, '2026-12-18T04:55Z'), [], new Date('2026-12-18T04:55:00Z'));
  const next = advanceStatus(base, { at: rolloverAt, checks }, now);
  const today = next.rows.find((row) => row.day === '2026-12-18');
  assert.equal(today.failed, 2, 'the live tick still counts a real fault');
  assert.equal(today.hard, 2);
  assert.equal(today.cells[5].state, 'red');
  assert.equal(next.hours['2026-12-18T05'].failed, 2);
  assert.ok(next.incidents.some((incident) => incident.class === 'menu_stale'));
});

test('(m) a recorded closed day passes as closed, with a green hour and no incident', () => {
  const at = '2026-12-21T06:05Z';
  const now = new Date('2026-12-21T06:05:00Z');
  const detail = '2026-12-21 is closed: the dining hall serves no lunch';
  const checks = run(
    {
      'menu-fresh': { ok: true, status: 200, closed: true, detail },
      'build-fresh': { ok: true, status: 200, closed: true, detail },
    },
    at
  );
  const page = payloadOf(checks, [], now);
  assert.equal(page.incidents.length, 0, 'a closed day opens no incident');
  assert.equal(page.open, null);
  assert.equal(page.notes.pending, null);
  assert.equal(page.notes.closed, detail);
  assert.equal(page.rows[0].cells[6].state, 'green', 'the closed hour is green');
  assert.equal(bannerHtml(page, now, 'menu'), '', 'no banner on a closed day');
});

test('(m) a weekday with no menu and no closed record still fails as before', () => {
  const page = payloadOf(fixtures.menuStale);
  assert.equal(page.incidents.length, 1);
  assert.equal(page.incidents[0].class, 'menu_stale');
  assert.equal(page.notes.closed, null);
});

test('slow checks are amber and never an incident', () => {
  const page = payloadOf(fixtures.slow);
  assert.equal(page.incidents.length, 0);
  assert.equal(page.rows[0].cells[14].state, 'amber');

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
  const html = bannerHtml({ lastCheckAt: '2026-12-09T14:00Z', open: OPEN }, NOW);
  assert.match(html, /class="incident-banner"/);
  assert.match(html, /href="\.\/status"/);
  assert.match(html, /Ratings database refused reads/);

  const $ = cheerio.load(`<html><body>${html}<div id="menu">menu</div></body></html>`);
  assert.equal($('body').children().first().attr('class'), 'incident-banner');
  assert.equal($('.incident-banner-note').length, 0, 'fresh data adds no note');

  const shipped = await readJson('status-now.json');
  assert.equal(typeof shipped.lastCheckAt, 'string', 'status-now.json has a check time');
  assert.ok(
    shipped.open === null || typeof shipped.open.title === 'string',
    'status-now.json names an open incident or none'
  );
});

test('(c) a stale file with an open incident keeps the bar and says the checks stopped', () => {
  const html = bannerHtml({ lastCheckAt: '2026-12-09T13:00Z', open: OPEN }, NOW);
  assert.match(html, /class="incident-banner"/);
  assert.match(html, /Ratings database refused reads/);
  assert.match(html, /Checks stopped: last check \d{1,2}:\d{2}\s?(am|pm)/i);

  const $ = cheerio.load(html);
  assert.equal($('.incident-banner-note').length, 1, 'the note is there once');
  assert.equal($('.incident-banner-text').text(), 'Ratings database refused reads');
});

test('(c) a banner inside a frame opens the status page beside it, never in the frame', async () => {
  const open = { lastCheckAt: '2026-12-09T14:00Z', open: OPEN };

  const framed = bannerHtml(open, NOW, 'menu', true);
  assert.match(framed, /href="\.\/status"/);
  assert.match(framed, /target="_blank"/, 'a frame is never replaced');
  assert.match(framed, /rel="noopener"/, 'the new tab cannot reach this page');

  const plain = bannerHtml(open, NOW, 'menu', false);
  assert.match(plain, /href="\.\/status"/);
  assert.doesNotMatch(plain, /target=/, 'on its own page it navigates in place');

  // The stale bar carries the same link, so it follows the same rule.
  const staleData = { lastCheckAt: '2026-12-09T13:00Z', open: null };
  assert.match(bannerHtml(staleData, NOW, 'menu', true), /target="_blank"/);
  assert.match(bannerHtml(staleData, NOW, 'menu', true), /rel="noopener"/);
  assert.doesNotMatch(bannerHtml(staleData, NOW, 'menu', false), /target=/);

  // The loader asks which window it is in, and a failed cross-origin read is
  // treated as framed, so it opens a tab rather than risk trapping the page.
  const script = await readText('status-banner.js');
  assert.match(script, /window\.self !== window\.top/);
  assert.match(script, /inFrame\(\)/);
  assert.match(script, /bannerHtml\(data, new Date\(\), pageName\(\), inFrame\(\)\)/);
});

async function backLinks() {
  const html = await readText('status.html');
  const $ = cheerio.load(html);
  return { html, $ };
}

test('(c) the status page has no way back of its own, framed or not', async () => {
  const { html, $ } = await backLinks();

  assert.equal($('a.back').length, 0, 'no small link above the title');
  assert.equal($('.back-note').length, 0, 'no line under the title either');
  assert.doesNotMatch($('body').text(), /Back to Hilltoppers Menu/, 'no sentence about a way back');

  // The bar is the only way back, and only when the page is not framed: the
  // one link to the menu page sits inside it.
  const bar = $('.topbar-tabs');
  assert.equal(bar.length, 1);
  assert.equal(bar.find('a[href="./"]').length, 1, 'Menu, inside the bar');
  assert.equal(
    $('a').filter((i, el) => $(el).attr('href') === './' && $(el).closest('.topbar-tabs').length === 0)
      .length,
    0,
    'no other link to the menu page'
  );

  // One version, asked for by the page and by the script that loads the bar.
  assert.match(html, new RegExp(`status-lib\\.js\\?v=${ASSET_VERSION}`));
  assert.match(await readText('status-banner.js'), new RegExp(`status-lib\\.js\\?v=${ASSET_VERSION}`));
});

test('(c) a stale timer never paints nothing green, and a fresh one paints nothing', () => {
  const fresh = { lastCheckAt: '2026-12-09T14:00Z', open: { title: 'x', short: 'x' } };
  assert.notEqual(bannerHtml(fresh, NOW), '');

  // 45 minutes without a check is the line: past it the bar says so instead of
  // going quiet, because silence would read as "all well".
  const late = bannerHtml({ lastCheckAt: '2026-12-09T13:44Z', open: null }, NOW);
  assert.match(late, /incident-banner--stale/);
  assert.match(late, /Checks stopped/);
  assert.match(late, /cannot say the site works/);

  assert.match(bannerHtml({}, NOW), /Checks stopped/, 'no check time is not health');
  assert.equal(bannerHtml(null, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T14:00Z', open: null }, NOW), '');
  assert.equal(
    bannerHtml({ lastCheckAt: '2026-12-09T15:00Z', open: { title: 'x' } }, NOW),
    '',
    'a time from the future is not a check we can trust'
  );
});

test('(c) the thin banner stays on the other pages, and /status uses the wide card', async () => {
  for (const page of ['index.html', 'polls.html', 'dashboard.html']) {
    const html = await readText(page);
    assert.match(html, /status-banner\.js/, `${page} must load the incident banner`);
  }

  const status = await readText('status.html');
  assert.doesNotMatch(status, /status-banner\.js/, 'no second red bar above the wide card');
  assert.match(status, /WORKER_ORIGIN[^\n]*\/status\.json/, 'the Worker file is the first choice');
  assert.ok(
    status.indexOf('${WORKER_ORIGIN}/status.json') < status.indexOf("'./status-page.json'"),
    'the copy on this site is the fallback'
  );

  const banner = await readText('status-banner.js');
  assert.match(banner, /workers\.dev\/status\.json/, 'the banner reads the Worker file first');
  assert.ok(
    banner.indexOf('read(WORKER)') < banner.indexOf('read(SITE)'),
    'the banner falls back to the site copy'
  );
});

test('(d) the checks no longer wait on GitHub, and the GitHub path stays a second check', async () => {
  const doc = parseYaml(await readText('.github/workflows/status.yml'));
  const trigger = doc.on ?? doc[true] ?? doc['true'];

  assert.equal(trigger.schedule, undefined, 'no schedule: the one there produced zero runs');
  assert.ok('workflow_dispatch' in trigger, 'it can still be run by hand');
  assert.ok(trigger.push, 'and on a change to its own files');
  assert.match(
    await readText('.github/workflows/status.yml'),
    /zero runs/,
    'the workflow says why the schedule went'
  );
  assert.equal(doc.permissions.contents, 'write');
  assert.equal(doc.jobs.check.uses, './.github/workflows/status-checks.yml', 'the job is shared');

  const job = parseYaml(await readText('.github/workflows/status-checks.yml'));
  assert.ok(Array.isArray(job.jobs.check.steps) && job.jobs.check.steps.length > 0);
  const runs = job.jobs.check.steps.map((step) => step.run || '').join('\n');
  assert.match(runs, /node scripts\/check-status\.mjs/);
  assert.match(runs, /status-data\.json status-page\.json status-now\.json/);

  // The menu workflow is the second trigger: GitHub's own schedule drops runs.
  const menu = parseYaml(await readText('.github/workflows/update-menu.yml'));
  assert.equal(
    menu.jobs.status.uses,
    './.github/workflows/status-checks.yml',
    'the menu workflow runs the same checks'
  );

  for (const path of [
    '.github/workflows/status.yml',
    '.github/workflows/status-checks.yml',
    '.github/workflows/update-menu.yml',
  ]) {
    assert.doesNotMatch(await readText(path), /secrets\./, `${path} reads no secret`);
  }

  // The Worker does the checks on a tick that is already there, keeps the result
  // in KV and serves it as JSON. Nothing in that path needs a key.
  const config = await readText('worker/wrangler.toml');
  assert.match(config, /crons = \["\* \* \* \* \*"/, 'the every-minute tick dispatches the five-minute status run');
  assert.match(config, /binding = "STATUS_KV"/, 'the status state has its own store');

  const index = await readText('worker/src/index.ts');
  assert.match(index, /handleStatus\(request/, '/status.json is served before the ratings routes');
  assert.match(index, /refreshStatus\(env/, 'the tick runs the checks');

  const checks = await readText('worker/src/status.ts');
  assert.match(checks, /from '\.\.\/\.\.\/scripts\/status-lib\.js'/, 'one list of checks, not two');
  for (const path of ['worker/src/status.ts', 'worker/src/index.ts', 'worker/wrangler.toml']) {
    assert.doesNotMatch(await readText(path), /secrets\.|API_KEY|API_TOKEN/, `${path} holds no key`);
  }
});

test('(f) the status card never claims health from old data', () => {
  const fresh = cheerio.load(renderStatusHtml(payloadOf(fixtures.healthy), NOW));
  assert.match(fresh('.banner').attr('class'), /banner--ok/);
  assert.match(fresh('.banner-title').text(), /All systems operational/);

  const staleNow = new Date('2026-12-09T16:30:00Z');
  const page = buildPayload({ checks: fixtures.healthy, incidents: [] }, staleNow);
  const $ = cheerio.load(renderStatusHtml(page, staleNow));
  assert.match($('.banner').attr('class'), /banner--stale/);
  assert.doesNotMatch($('.banner').text(), /All systems operational/);
  assert.match($('.banner-title').text(), /Checks stopped/);
  assert.match($('.banner-sub').text(), /Last check \d{1,2}:\d{2}\s?(am|pm)/i);
  assert.match($('.banner-sub').text(), /cannot say the site works/);

  assert.equal(staleInfo({ lastCheckAt: '2026-12-09T13:45Z' }, NOW), null, '45 minutes is fresh');
  assert.ok(staleInfo({ lastCheckAt: '2026-12-09T13:44Z' }, NOW), '46 minutes is stale');
  assert.ok(staleInfo({}, NOW), 'no check time is unknown, not healthy');
});

test('(f) a stale card keeps the open incident and notes the last check', () => {
  const data = {
    checks: [...run({}, '2026-12-09T09:00Z'), ...run(failAll(ROUTES, { status: 503, body: LIMIT_SAID }), '2026-12-09T09:00Z')],
    incidents: [],
  };
  const page = buildPayload(data, NOW);
  const $ = cheerio.load(renderStatusHtml(page, NOW));

  assert.ok(NOW.getTime() - Date.parse(page.lastCheckAt) > STALE_MS, 'the fixture is stale');
  assert.match($('.banner').attr('class'), /banner--bad/);
  assert.match($('.banner-title').text(), /free daily read limit/);
  assert.equal($('.banner-note').length, 1, 'the card says the checks stopped');
  assert.match($('.banner-note').text(), /Checks stopped: last check \d{1,2}:\d{2}\s?(am|pm)/i);

  const empty = cheerio.load(renderStatusHtml({ rows: [], windows: [], incidents: [], notes: {} }, NOW));
  assert.equal(empty('.banner--ok').length, 0, 'an empty file is not green');
  assert.match(empty('.banner-title').text(), /Checks stopped/);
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

test('(g) one tick folds into the page file without losing the days before it', () => {
  const base = buildPayload({ schema: 2, checks: run({}, '2026-12-09T09:00Z'), incidents: [] }, NOW);
  const next = advanceStatus(base, { at: AT, checks: run({}, AT) }, NOW);

  assert.equal(next.rows.length, base.rows.length, 'every day is still there');
  const today = next.rows[0];
  assert.equal(today.day, TODAY);
  assert.equal(today.made, RUN_LENGTH * 2, 'both runs count');
  assert.equal(today.failed, 0);
  assert.equal(today.cells[14].state, 'green');
  assert.equal(today.cells[14].checked, true);
  assert.equal(today.cells[9].state, 'green', 'the earlier hour is carried forward');
  assert.equal(next.windows[0].made, RUN_LENGTH * 2, 'today adds up from the rows');
  assert.equal(next.lastCheckAt, AT);
  assert.equal(next.firstCheckAt, '2026-12-09T09:00Z');
  assert.equal(next.open, null);
  assert.equal(staleInfo(next, new Date('2026-12-09T15:10:00Z')).text.startsWith('Checks stopped'), true);
});

test('(g) a failed tick opens one incident, and the next good tick closes it', () => {
  const base = buildPayload({ schema: 2, checks: [], incidents: [] }, NOW);
  const down = advanceStatus(
    base,
    { at: AT, checks: run(failAll(ROUTES, { status: 503, body: LIMIT_SAID })) },
    NOW
  );

  assert.equal(down.incidents.length, 1, 'eight failed routes are one incident');
  assert.equal(down.incidents[0].class, 'd1_read_limit');
  assert.equal(down.incidents[0].source, undefined, 'served as the page reads it');
  assert.equal(down.open.part, 'Account', 'the banner gets its short title');
  assert.equal(down.open.short, CLASSES.d1_read_limit.short);
  assert.match(bannerHtml(down, NOW), new RegExp(CLASSES.d1_read_limit.short));
  assert.equal(bannerHtml(down, NOW).includes('Checks stopped'), false, 'the tick is fresh');

  const back = advanceStatus(
    down,
    { at: '2026-12-09T14:35Z', checks: run({}, '2026-12-09T14:35Z') },
    new Date('2026-12-09T14:35:00Z')
  );
  assert.equal(back.open, null);
  assert.equal(back.incidents[0].end, '2026-12-09T14:35Z');
  assert.equal(bannerHtml(back, new Date('2026-12-09T14:35:00Z')), '', 'the bar goes when it is over');
});

test('(g) a green tick does not paint over a red hour the file already had', () => {
  const base = buildPayload(
    { schema: 2, checks: run(failAll(ROUTES, { status: 503, body: DB_SAID }), AT), incidents: [] },
    NOW
  );
  assert.equal(base.rows[0].cells[14].state, 'red');

  const next = advanceStatus(
    base,
    { at: '2026-12-09T14:25Z', checks: run({}, '2026-12-09T14:25Z') },
    new Date('2026-12-09T14:25:00Z')
  );
  assert.equal(next.rows[0].cells[14].state, 'red', 'the hour keeps what it saw');
});

// --- (h) every class opens, explains itself, and closes ----------------------

const WRITE_SAID =
  '{"error":"D1_ERROR: Requests to this database have exceeded the daily write limit of the free tier"}';
const SCHEMA_SAID = '{"error":"D1_ERROR: no such table: votes"}';
const UNREACHABLE_SAID = '{"error":"D1_ERROR: could not open the database"}';
const SHAPE_SAID = '{"error":"no dishes in the stats answer"}';

// One fixture per class: each is built only from what a failure actually says,
// so the table below is also the proof that nothing is guessed.
const CLASS_FIXTURES = {
  d1_read_limit: run(failAll(ROUTES, { status: 503, body: LIMIT_SAID })),
  d1_write_limit: run(failAll(ROUTES, { status: 503, body: WRITE_SAID })),
  d1_schema: run(failAll(ROUTES, { status: 500, body: SCHEMA_SAID })),
  d1_unreachable: run(failAll(ROUTES, { status: 503, body: UNREACHABLE_SAID })),
  d1_error: run(failAll(ROUTES, { status: 503, body: DB_SAID })),
  worker_down: run(failAll(ROUTES, { status: 0, body: 'fetch failed' })),
  bad_shape: run({ stats: { ok: false, status: 200, body: SHAPE_SAID } }),
  menu_stale: run({
    'menu-fresh': { ok: false, status: 0, detail: 'menu-all.json has no day for 2026-12-09' },
  }),
  build_stale: run({
    'build-fresh': { ok: false, status: 200, detail: 'menu-all.json was written 2 days ago' },
  }),
  page_script: run({ 'page-assets': { ok: false, status: 0, detail: 'status-banner.js did not load' } }),
  asset_mismatch: run({
    'page-assets': { ok: false, status: 200, detail: 'status.html asks for v6, status-banner.js asks for v7' },
  }),
  site_down: run({ site: { ok: false, status: 0, body: 'fetch failed' } }),
  page_down: run({ 'polls-page': { ok: false, status: 500, body: 'Internal error' } }),
};

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('(h) every class opens its own incident, says four plain lines, and closes by itself', () => {
  for (const [key, checks] of Object.entries(CLASS_FIXTURES)) {
    const page = payloadOf(checks);
    assert.equal(page.incidents.length, 1, `${key}: one incident for the part`);
    const incident = page.incidents[0];
    assert.equal(incident.class, key, `${key}: class read from the failure`);
    assert.ok(incident.title && incident.short && incident.part, `${key}: says what it is`);
    assert.ok(CLASSES[key], `${key}: has its own words`);

    for (const line of ['what', 'means', 'works', 'next']) {
      assert.ok(String(incident[line]).length > 10, `${key}: ${line} is a real line, not a stub`);
    }
    assert.notEqual(incident.what, incident.means, `${key}: the four lines differ`);

    // The status page prints all four lines.
    const $ = cheerio.load(renderStatusHtml(page, NOW));
    const text = $('.incident').text();
    assert.ok(text.includes(incident.what), `${key}: the page says what broke`);
    assert.ok(text.includes(incident.means), `${key}: the page says what it means`);
    assert.ok(text.includes(incident.works), `${key}: the page says what still works`);
    assert.ok(text.includes(incident.next), `${key}: the page says what happens next`);

    // The banner, on the page that feels it, names it and points at /status.
    const felt = incident.pages[0];
    const bar = bannerHtml(page, NOW, felt);
    assert.match(bar, /href="\.\/status"/, `${key}: the bar links to the status page`);
    assert.match(bar, new RegExp(escapeRe(incident.short)), `${key}: the bar names it`);
    assert.match(bar, /Stopped:/, `${key}: the bar says what stopped`);
    assert.match(bar, /Still works:/, `${key}: the bar says what still works`);

    // The first run where the part passes again closes it, with no other step.
    const backAt = '2026-12-09T14:40Z';
    const later = advanceStatus(
      page,
      { at: backAt, checks: run({}, backAt) },
      new Date('2026-12-09T14:40:00Z')
    );
    assert.equal(later.incidents[0].end, backAt, `${key}: closes at the good run`);
    assert.equal(later.open, null, `${key}: nothing stays open`);
    assert.equal(
      bannerHtml(later, new Date('2026-12-09T14:40:00Z'), felt),
      '',
      `${key}: the bar goes on its own`
    );
  }
});

test('(h) an incident recorded before the four lines existed gains them', () => {
  const base = buildPayload({ schema: 3, checks: [], incidents: [] }, NOW);
  base.incidents = [
    {
      id: '2026-12-09T07:05Z-database',
      start: '2026-12-09T07:05Z',
      end: '2026-12-10T00:00Z',
      class: 'd1_read_limit',
      part: 'Account',
      title: 'Ratings database refused reads',
      meaning: 'old words',
    },
  ];

  const next = advanceStatus(base, { at: AT, checks: run({}, AT) }, NOW);
  const old = next.incidents.find((incident) => incident.id === '2026-12-09T07:05Z-database');
  assert.equal(old.class, 'd1_read_limit');
  for (const line of ['what', 'means', 'works', 'next']) {
    assert.ok(String(old[line]).length > 10, `${line} is filled in, not blank`);
  }
  const $ = cheerio.load(renderStatusHtml(next, NOW));
  assert.doesNotMatch($('.incident').text(), /What broke:\s*What it means:/, 'no blank labels');
});

test('(h) a page banners only the incident it feels', () => {
  const page = payloadOf(run({ 'votes-day': { ok: false, status: 503, body: DB_SAID } }));
  assert.equal(page.incidents[0].class, 'd1_error');
  assert.deepEqual(page.incidents[0].pages, ['polls'], 'today\'s votes are read on the poll page');
  assert.match(bannerHtml(page, NOW, 'polls'), /incident-banner/);
  assert.equal(bannerHtml(page, NOW, 'menu'), '', 'a dead votes route must not banner the menu');

  const menuDay = payloadOf(run({ 'menu-day': { ok: false, status: 503, body: DB_SAID } }));
  assert.match(bannerHtml(menuDay, NOW, 'menu'), /incident-banner/);
  assert.equal(bannerHtml(menuDay, NOW, 'polls'), '', 'nor the poll for a menu-only failure');

  const all = payloadOf(fixtures.ratingsDown);
  for (const page_ of ['menu', 'polls', 'dashboard']) {
    assert.match(bannerHtml(all, NOW, page_), /incident-banner/, `a dead ratings database is felt on ${page_}`);
  }
});

test('(h) one failing run opens nothing; the second look confirms it', () => {
  const once = run(
    Object.fromEntries(
      ROUTES.map((name) => [name, { ok: false, status: 503, body: DB_SAID, confirmed: false }])
    )
  );
  const page = payloadOf(once);
  assert.equal(page.incidents.length, 0, 'a single blip raises no incident');
  assert.equal(page.open, null);
  assert.equal(bannerHtml(page, NOW), '', 'and no banner');
  assert.match(page.notes.pending, /GET \/api\/stats/, 'the page says a check is waiting');

  const twice = run(failAll(ROUTES, { status: 503, body: DB_SAID }));
  assert.equal(payloadOf(twice).incidents.length, 1, 'the confirmed failure opens it');
});

test('(h) an hour whose checks did not run has its own state and reason', () => {
  const baseAt = '2026-12-09T08:00Z';
  const base = buildPayload(
    { schema: 2, checks: run({}, baseAt), incidents: [] },
    new Date('2026-12-09T08:10:00Z')
  );
  const tickAt = '2026-12-09T12:00Z';
  const next = advanceStatus(
    base,
    { at: tickAt, checks: run({}, tickAt) },
    new Date('2026-12-09T12:00:00Z')
  );
  const today = next.rows[0];

  for (const hour of [9, 10, 11]) {
    assert.equal(today.cells[hour].state, 'missed', `hour ${hour} says the checks did not run`);
  }
  assert.equal(today.cells[8].state, 'green', 'the checked hour stays checked');
  assert.equal(today.cells[12].state, 'green');
  assert.equal(today.missed, 3);
  assert.equal(today.state, 'unknown', 'a day with missed hours is not called green');

  const $ = cheerio.load(renderStatusHtml(next, new Date('2026-12-09T12:00:00Z')));
  assert.equal($('.bar--missed').length, 3, 'no grey hours: they are drawn as missed');
  assert.match($('.bar--missed').first().attr('aria-label'), /No checks yet/);
  assert.match($('.legend').text(), /Checks did not run/);
});

test('(h) one run costs a counted number of rows and stays far inside the free day', () => {
  assert.ok(RUN_ROWS > 0, 'every read is counted');
  const perDay = RUN_ROWS * 288;
  assert.ok(RUN_ROWS <= 300, `a five-minute run reads ${RUN_ROWS} rows`);
  assert.ok(
    perDay < 5_000_000 * 0.02,
    `288 runs read ${perDay} rows, which must stay under 2% of the free day`
  );
  // The page carries the number, so the cost is visible without a deploy.
  assert.equal(payloadOf(fixtures.healthy).notes.runRows, RUN_ROWS);
});

test('(h) the run covers every page, route, the file, the build and the assets', () => {
  for (const name of [
    'site',
    'polls-page',
    'status-page',
    'dashboard-page',
    'page-assets',
    'menu-fresh',
    'build-fresh',
    'db-read',
    'stats',
    'dishes',
    'ratings',
    'votes-day',
    'side-scores-day',
    'menu-day',
    'leaderboard',
    'ratings-present',
  ]) {
    assert.ok(NAMES.includes(name), `${name} is checked every five minutes`);
  }
});

test('(j) one slow answer does not colour an hour; two do', () => {
  // A warm run answers in well under a second. One answer over the slow line is
  // a cold start, not a fault: the hour stays green and the day stays ok.
  const one = payloadOf(run({ stats: { ms: 6100 } }));
  assert.equal(one.rows[0].cells[14].state, 'green', 'one slow answer is not an amber hour');
  assert.equal(one.rows[0].slow, 1, 'it is still counted as slow');
  assert.equal(one.rows[0].state, 'ok', 'and the day does not go amber for it');
  assert.equal(one.incidents.length, 0, 'nothing is an incident');

  const two = payloadOf(run({ stats: { ms: 6100 }, dishes: { ms: 6100 } }));
  const cell = two.rows[0].cells[14];
  assert.equal(cell.state, 'amber', 'two slow answers in the hour are amber');
  assert.equal(cell.reason, 'slow', 'and the cell says why');
  assert.equal(two.rows[0].state, 'amber', 'the day follows the hour');
  assert.equal(
    hourCard({ day: TODAY, hour: 14, state: cell.state, reason: cell.reason, now: NOW }).state,
    'Slow answers'
  );
});

test('(j) a rising second sample still makes the hour amber', () => {
  const page = payloadOf(fixtures.trend);
  const cell = page.rows[0].cells[14];
  assert.equal(cell.state, 'amber', '120 ms then 900 ms is a trend, not one slow answer');
  assert.equal(cell.reason, 'slow');
  assert.equal(
    hourCard({ day: TODAY, hour: 14, state: cell.state, reason: cell.reason, now: NOW }).state,
    'Slow answers'
  );
});

test('(j) a content failure keeps its amber hour and its own words in the card', () => {
  const page = payloadOf(fixtures.noScores);
  const cell = page.rows[0].cells[14];
  assert.equal(cell.state, 'amber', 'a route that answered with nothing is not red');
  assert.equal(cell.reason, 'content', 'the cell says it was not slowness');

  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const bar = $(`.bar[data-at="${TODAY}T14"]`);
  assert.match(bar.attr('class'), /bar--amber/);
  assert.equal(bar.attr('data-reason'), 'content');
  assert.match(bar.attr('aria-label'), /No dish carries a score/);
  assert.doesNotMatch(bar.attr('aria-label'), /Slow answers/, 'not called slow when it was not slow');

  const card = hourCard({ day: TODAY, hour: 14, state: 'amber', reason: 'content', now: NOW });
  assert.equal(card.state, 'No dish carries a score');

  // A red hour keeps its own words, whatever the reason says.
  assert.equal(hourCard({ day: TODAY, hour: 14, state: 'red', reason: 'failed', now: NOW }).state, 'Failed checks');
});

test('(j) a cell written before `reason` existed still shows a full card', () => {
  const old = hourCard({ day: TODAY, hour: 14, state: 'amber', now: NOW });
  assert.equal(old.state, 'Slow answers', 'the older wording, not an empty line');
  assert.equal(old.quiet, true);
  assert.deepEqual(old.incidents, []);
  assert.match(hourLabel({ day: TODAY, hour: 14, state: 'amber', now: NOW }), /Slow answers/);

  // The page and the tick both accept a file whose cells carry no reason.
  const page = payloadOf(fixtures.healthy);
  page.rows[0].cells[14] = { state: 'amber' };
  const $ = cheerio.load(renderStatusHtml(page, NOW));
  const bar = $(`.bar[data-at="${TODAY}T14"]`);
  assert.match(bar.attr('class'), /bar--amber/);
  assert.equal(bar.attr('data-reason'), undefined);
  assert.match(bar.attr('aria-label'), /Slow answers/);
});

test('(j) the five-minute tick uses the same slow rule and keeps the reason', () => {
  const baseAt = '2026-12-09T14:00Z';
  const base = buildPayload({ schema: 3, checks: run({}, baseAt), incidents: [] }, new Date('2026-12-09T14:00:00Z'));

  const one = advanceStatus(
    base,
    { at: '2026-12-09T14:05Z', checks: run({ stats: { ms: 6100 } }, '2026-12-09T14:05Z') },
    new Date('2026-12-09T14:05:00Z')
  );
  assert.equal(one.rows[0].cells[14].state, 'green', 'one slow answer in the hour stays green');
  assert.equal(one.rows[0].cells[14].reason, undefined);

  const two = advanceStatus(
    one,
    {
      at: '2026-12-09T14:10Z',
      checks: run({ stats: { ms: 6100 }, dishes: { ms: 6100 } }, '2026-12-09T14:10Z'),
    },
    new Date('2026-12-09T14:10:00Z')
  );
  assert.equal(two.rows[0].cells[14].state, 'amber', 'two slow answers are amber');
  assert.equal(two.rows[0].cells[14].reason, 'slow');

  const later = advanceStatus(
    two,
    { at: '2026-12-09T14:15Z', checks: run({}, '2026-12-09T14:15Z') },
    new Date('2026-12-09T14:15:00Z')
  );
  assert.equal(later.rows[0].cells[14].state, 'amber', 'one good run does not undo it');
  assert.equal(later.rows[0].cells[14].reason, 'slow', 'and it still says why');

  // An old amber cell with no reason keeps its colour and gains none.
  const oldFile = buildPayload({ schema: 3, checks: run({}, baseAt), incidents: [] }, new Date('2026-12-09T14:00:00Z'));
  oldFile.rows[0].cells[14] = { state: 'amber' };
  const oldNext = advanceStatus(
    oldFile,
    { at: '2026-12-09T14:20Z', checks: run({}, '2026-12-09T14:20Z') },
    new Date('2026-12-09T14:20:00Z')
  );
  assert.equal(oldNext.rows[0].cells[14].state, 'amber');
  assert.equal(oldNext.rows[0].cells[14].reason, undefined, 'no reason is invented for it');
});

test('(k) the site bar is four plain links, in the same order on every page', async () => {
  const pages = {
    'index.html': { active: 'Menu', hrefs: ['#menu', '#dashboard', './polls', './status'] },
    'polls.html': { active: 'Polls', hrefs: ['./', './#dashboard', './polls', './status'] },
    'status.html': { active: 'Status', hrefs: ['./', './#dashboard', './polls', './status'] },
  };

  for (const [file, expected] of Object.entries(pages)) {
    const $ = cheerio.load(await readText(file));
    const bar = $('.topbar-tabs').first();
    assert.equal(bar.length, 1, `${file}: one bar`);
    assert.equal(bar.get(0).tagName, 'nav', `${file}: the bar is navigation`);
    assert.equal(bar.attr('aria-label'), 'Site section');
    assert.equal(bar.attr('role'), undefined, `${file}: not a tablist`);

    const links = bar.find('.topbar-tab');
    assert.deepEqual(links.map((i, el) => $(el).text()).get(), ['Menu', 'Dashboard', 'Polls', 'Status']);
    assert.deepEqual(links.map((i, el) => $(el).attr('href')).get(), expected.hrefs, `${file}: hrefs`);
    assert.equal(bar.find('[role="tab"]').length, 0, `${file}: no pane tab beside the links`);
    assert.equal(bar.find('[aria-selected]').length, 0, `${file}: nothing pretends to be a tab`);

    const active = bar.find('.topbar-tab.active');
    assert.equal(active.length, 1, `${file}: one marked`);
    assert.equal(active.text(), expected.active);
    assert.equal(active.attr('aria-current'), 'page');
    assert.equal(bar.find('[aria-current="page"]').length, 1);
  }
});

test('(k) the two pane links keep the pane switch, and the embed keeps no bar', async () => {
  const html = await readText('index.html');
  const $ = cheerio.load(html);

  assert.equal($('.topbar-tab[data-view="menu"]').attr('href'), '#menu');
  assert.equal($('.topbar-tab[data-view="dashboard"]').attr('href'), '#dashboard');
  assert.equal($('.topbar-tab:not([data-view])').length, 2, 'Polls and Status switch no pane');

  // The hash is the one mechanism: it picks the pane, survives a reload and
  // makes Back work, so the two links need no click handler of their own.
  assert.match(html, /window\.addEventListener\('hashchange', openDashboard\)/);
  assert.match(html, /showView\(location\.hash\.replace/);

  // The embed is the widget alone, so its bar is still hidden there.
  assert.match(html, /body\.embed \.topbar \{\s*display: none;/);
});

test('(k) the bar sits above each page\'s own heading', async () => {
  const status = (await readText('status.html'));
  assert.ok(status.indexOf('class="topbar-tabs"') < status.indexOf('<h1>Status</h1>'), 'bar first');

  const polls = await readText('polls.html');
  assert.ok(polls.indexOf('class="topbar-tabs"') < polls.indexOf('id="question"'), 'bar above the question');
});

test('(l) no section bar is drawn inside a frame, on every page', async () => {
  const hides = {
    'index.html': /html\.framed \.topbar \{\s*display: none;/,
    'polls.html': /html\.framed \.topbar-tabs \{\s*display: none;/,
    'status.html': /html\.framed \.topbar-tabs \{\s*display: none;/,
  };

  for (const [page, rule] of Object.entries(hides)) {
    const html = await readText(page);
    const $ = cheerio.load(html);
    const css = $('style').map((i, el) => $(el).text()).get().join('\n');

    assert.match(html, /window\.self !== window\.top/, `${page}: compares the two windows`);
    assert.match(html, /classList\.add\('framed'\)/, `${page}: marks the page`);
    assert.match(
      html,
      /try \{\s*framed = window\.self !== window\.top;\s*\} catch \(error\) \{\s*framed = true;/,
      `${page}: a blocked cross-origin read counts as framed`
    );
    assert.match(css, rule, `${page}: the bar is hidden in a frame`);
  }

  // In a frame the status page draws nothing of the site's own but that bar.
  const status = await readText('status.html');
  assert.doesNotMatch(status, /class="back-note"/, 'no frame-only way back');
  assert.doesNotMatch(status, /Back to Hilltoppers Menu/, 'and no sentence about one');

  // The embed flag keeps its own rule beside the new one.
  const index = await readText('index.html');
  assert.match(index, /body\.embed \.topbar \{\s*display: none;/);
});

test('(l) the status page drops the long lede and its spare way back', async () => {
  const $ = cheerio.load(await readText('status.html'));

  const lede = $('p.lede');
  assert.equal(lede.length, 1, 'one short line, not a paragraph');
  assert.equal(lede.text().trim(), 'Eighteen checks, every five minutes.');
  assert.ok(lede.text().trim().length < 45, 'short');

  // Nothing else came along: the grid, the incidents and the footer stay, with
  // the footer's own file links untouched.
  assert.equal($('#status-body').length, 1);
  assert.match($('.foot').text(), /status\.json/);
  assert.equal($('.foot a[href="./status-page.json"]').length, 1);
  assert.equal($('.foot a[href="./status-data.json"]').length, 1);
});

test('(k) the bar holds four labels on a phone, one row, no pills', async () => {
  for (const page of ['index.html', 'polls.html', 'status.html']) {
    const $ = cheerio.load(await readText(page));
    const css = $('style').map((i, el) => $(el).text()).get().join('\n');

    assert.match(css, /\.topbar-tabs \{[^}]*display: flex;/, `${page}: one row of links`);
    assert.match(css, /\.topbar-tab \{[^}]*white-space: nowrap;/, `${page}: a label never wraps`);
    assert.match(
      css,
      /@media \(max-width: 560px\) \{[\s\S]{0,300}?\.topbar-tab \{\s*min-height: 44px;/,
      `${page}: a full tap target on a phone`
    );
    assert.doesNotMatch(css, /\.topbar-tab[^{]*\{[^}]*border-radius: 999px/, `${page}: no pill`);
    assert.doesNotMatch(css, /\.topbar-tab[^{]*\{[^}]*gradient/, `${page}: no gradient`);
  }
});

test('(i) one card serves the grid, and it starts hidden', () => {
  const $ = cheerio.load(renderStatusHtml(payloadOf(fixtures.healthy), NOW));
  assert.equal($('.bar-card').length, 1, 'one card, not one per bar');
  assert.equal($('#bar-card').attr('role'), 'tooltip');
  assert.notEqual($('#bar-card').attr('hidden'), undefined, 'hidden until a bar is picked');
  assert.equal(
    $('.bar').filter((i, el) => $(el).attr('data-at') === '2026-12-09T13').length,
    1,
    'a bar knows the hour it stands for'
  );
});

test('(i) the card names the hour, its state, and the incident that touched it', () => {
  const page = payloadOf(fixtures.readLimit);
  const card = hourCard({
    day: TODAY,
    hour: 14,
    state: 'red',
    incidents: page.incidents,
    now: NOW,
  });

  assert.equal(card.time, 'Wed 09 Dec, 14:00–15:00 UTC');
  assert.equal(card.state, 'Failed checks');
  assert.equal(card.incidents.length, 1);
  assert.equal(
    card.incidents[0],
    'Ratings paused for today · from 09 Dec 14:20 UTC · 10m so far',
    'the short title, the span and how long it has lasted'
  );
  assert.equal(card.more, 0);
  assert.equal(card.quiet, false);

  // A closed incident says its own span once, and how long it lasted.
  const closed = { ...page.incidents[0], start: '2026-12-09T07:05Z', end: '2026-12-09T09:35Z' };
  assert.equal(
    incidentSpan(closed, NOW),
    'Ratings paused for today · 09 Dec 07:05–09:35 UTC · lasted 2h 30m'
  );
  assert.equal(
    incidentSpan({ ...closed, start: '2026-12-09T23:10Z', end: '2026-12-10T00:05Z' }, NOW),
    'Ratings paused for today · 09 Dec 23:10 UTC – 10 Dec 00:05 UTC · lasted 55m',
    'a span across midnight keeps both days'
  );
});

test('(i) the card says nothing it cannot read, and a quiet hour says so', () => {
  const page = payloadOf(fixtures.healthy);
  const quiet = hourCard({
    day: TODAY,
    hour: 13,
    state: 'green',
    incidents: page.incidents,
    now: NOW,
  });
  assert.equal(quiet.state, 'All checks passed');
  assert.deepEqual(quiet.incidents, []);
  assert.equal(quiet.quiet, true, 'the card says no incident was reported');
  assert.equal(quiet.more, 0);

  assert.equal(hourCard({ day: TODAY, hour: 20, state: 'later' }).state, 'Not reached yet');
  assert.equal(hourCard({ day: TODAY, hour: 9, state: 'missed' }).state, 'No checks yet');
  assert.equal(hourCard({ day: TODAY, hour: 9, state: 'amber' }).state, 'Slow answers');
  assert.equal(hourCard({ day: TODAY, hour: 9, state: 'odd' }).state, '', 'no word for an unknown state');
  assert.equal(hourCard({ day: TODAY, hour: 9 }).state, '');
});

test('(i) the card lists two incidents at most, and only the hours they touched', () => {
  const incidents = [
    { short: 'A', start: '2026-12-09T10:05Z', end: '2026-12-09T10:20Z' },
    { short: 'B', start: '2026-12-09T10:30Z', end: '2026-12-09T10:45Z' },
    { short: 'C', start: '2026-12-09T10:50Z', end: '2026-12-09T11:10Z' },
  ];
  const card = hourCard({ day: TODAY, hour: 10, state: 'red', incidents, now: NOW });
  assert.equal(card.incidents.length, 2, 'two lines, no more');
  assert.equal(card.more, 1);
  assert.match(card.incidents[0], /^A · /);
  assert.match(card.incidents[1], /^B · /);
  assert.match(hourLabel({ day: TODAY, hour: 10, state: 'red', incidents, now: NOW }), /and 1 more$/);

  assert.equal(incidentsInHour(incidents, TODAY, 11).length, 1, 'C runs from 10:50 into 11');
  assert.equal(incidentsInHour(incidents, TODAY, 9).length, 0);

  // An incident that ends as an hour starts is not in that hour.
  const edge = [{ short: 'D', start: '2026-12-09T08:00Z', end: '2026-12-09T09:00Z' }];
  assert.equal(incidentsInHour(edge, TODAY, 9).length, 0);
  assert.equal(incidentsInHour(edge, TODAY, 8).length, 1);
});

test('(i) a bar grows on a transform, and the card follows the pointer, Tab and a tap', async () => {
  const { html } = await backLinks();

  // Growth is a transform with a fixed origin: nothing below or beside moves.
  assert.match(html, /transform-origin: bottom center/);
  assert.match(html, /transform: scaleY\(1\.18\)/, 'the bar under the pointer is tallest');
  assert.match(html, /transform: scaleY\(1\.09\)/, 'its neighbour is taller');
  assert.match(html, /transform: scaleY\(1\.04\)/, 'and the one past that, less');
  assert.match(html, /\.bar:hover \+ \.bar,\s*\n\s*\.bar:focus-visible \+ \.bar,/, 'both sides grow');
  assert.doesNotMatch(
    html,
    /\.bar:hover[^{]*\{[^}]*height:/,
    'a hovered bar never changes its own height in the layout'
  );

  // A visible ring for the keyboard, and a way out.
  assert.match(html, /outline: 2px solid var\(--green\)/);
  assert.match(html, /event\.key === 'Escape'/);
  assert.match(html, /focusin/, 'Tab shows the same card');

  // A tap shows it; nothing is left to hover alone.
  assert.match(html, /event\.pointerType === 'touch'/);
  assert.match(html, /window\.matchMedia\('\(hover: none\)'\)/);

  // It never leaves the window, and it flips when the space above is gone.
  assert.match(html, /position: fixed/);
  assert.match(html, /max-width: min\(260px, calc\(100vw - 16px\)\)/);
  assert.match(html, /window\.innerWidth - box\.width - gap/);
  assert.match(html, /if \(top < gap\) top = rect\.bottom \+ gap;/);
  assert.match(html, /window\.innerHeight - box\.height - gap/);

  // Reduced motion drops the growth animation and still shows the card.
  const reduced = html.slice(html.indexOf('prefers-reduced-motion'));
  assert.match(reduced, /\.bar \{\s*transition: none;/);
  assert.doesNotMatch(reduced.slice(0, 200), /display: none|hidden/, 'the card is not hidden');
});
