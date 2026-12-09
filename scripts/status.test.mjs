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
  CHECKS,
  STALE_MS,
  bannerHtml,
  buildPayload,
  advanceStatus,
  classifyCheck,
  formatPercent,
  formatUptime,
  incidentsFor,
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

test('(a) an open incident shows red at the top and in the grid', () => {
  const data = {
    checks: [...run({}, '2026-12-09T09:00Z'), ...run(failAll(ROUTES, { status: 503, body: LIMIT_SAID }), '2026-12-09T09:00Z')],
    incidents: [],
  };
  const now = new Date('2026-12-09T09:20:00Z');
  const page = buildPayload(data, now);
  const $ = cheerio.load(renderStatusHtml(page, now));

  assert.match($('.banner').attr('class'), /banner--bad/);
  assert.match($('.banner-title').text(), /over the free daily read limit/);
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

test('(c) a stale file with nothing open paints nothing', () => {
  const fresh = { lastCheckAt: '2026-12-09T14:00Z', open: { title: 'x', short: 'x' } };
  assert.notEqual(bannerHtml(fresh, NOW), '');

  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T13:44Z', open: null }, NOW), '', '46 minutes is stale');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T13:44Z', open: null }, NOW), '');
  assert.equal(bannerHtml(null, NOW), '');
  assert.equal(bannerHtml({}, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T14:00Z', open: null }, NOW), '');
  assert.equal(bannerHtml({ lastCheckAt: '2026-12-09T15:00Z', open: { title: 'x' } }, NOW), '');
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
  assert.match(config, /crons = \["\*\/5 \* \* \* \*"/, 'a five-minute tick already exists');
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
  assert.match($('.banner-title').text(), /over the free daily read limit/);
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
  assert.equal(today.made, 26, 'both runs count');
  assert.equal(today.failed, 0);
  assert.equal(today.cells[14].state, 'green');
  assert.equal(today.cells[14].checked, true);
  assert.equal(today.cells[9].state, 'green', 'the earlier hour is carried forward');
  assert.equal(next.windows[0].made, 26, 'today adds up from the rows');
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
  assert.equal(down.open.short, 'Over the daily read limit');
  assert.match(bannerHtml(down, NOW), /Over the daily read limit/);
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
