/**
 * The status checks as the Worker runs them.
 *
 * The point of these tests is the split the page depends on: the tick needs the
 * network, and the answer must not. So `/status.json` is exercised with a
 * database handle that throws if anything touches it, and the tick is given a
 * stubbed site and a stubbed route table so no test leaves the machine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import worker from './index';
import { STATUS_KEY, refreshStatus, resetStatusCache, type StatusEnv } from './status';
import { dispatch } from './dispatch';
import { CHECKS, CLASSES, RUN_ROWS, SITE_ORIGIN, WORKER_ORIGIN, buildPayload, runChecks } from '../../scripts/status-lib.js';

let mf: Miniflare;
let kv: KVNamespace;

const LIMIT_SAID =
  'D1_ERROR: Requests to this database have exceeded the daily read limit of the free tier';

/** Any read of the database fails the test that made this handle. */
const NO_D1 = new Proxy({} as D1Database, {
  get() {
    throw new Error('the status path must not read D1');
  }
});

/** A KV handle that counts its reads, to prove one read serves a burst. */
function countingKv(target: KVNamespace, counter: { gets: number }): KVNamespace {
  return new Proxy(target, {
    get(source, property) {
      if (property === 'get') {
        return async (...args: unknown[]) => {
          counter.gets += 1;
          return (source.get as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
      const value = Reflect.get(source, property, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  }) as KVNamespace;
}

const env = (): StatusEnv => ({ RATINGS_DB: NO_D1, STATUS_KV: kv }) as unknown as StatusEnv;

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });

const schoolDay = (at: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(at));

const TODAY_LUNCH = {
  lunch: { classicKitchen: [{ name: 'Soup' }], globalFare: [{ name: 'Rice' }] }
};

/**
 * The site and Worker files, stubbed. The keys are paths under SITE_ORIGIN or
 * WORKER_ORIGIN, so the match is on the whole URL.
 */
function siteFetch(routes: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const path = Object.keys(routes).find(
      (key) => url === `${SITE_ORIGIN}${key}` || url === `${WORKER_ORIGIN}${key}`
    );
    if (path) return routes[path]();
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
}

// The version the shipped pages ask for, so a bump does not break the stubs.
const VERSION =
  /status-lib\.js\?v=(\d+)/.exec(
    readFileSync(new URL('../../status-banner.js', import.meta.url).pathname, 'utf8')
  )?.[1] || '7';

/** A page that is the real page: its markers are in it and it is not an empty shell. */
const page = (markers: string[], bytes: number, extra = '') =>
  new Response(
    `<html><head><title>Hilltoppers</title></head><body>${markers.join('\n')}${extra}${'x'.repeat(
      bytes
    )}</body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html' } }
  );

/** Every page, file and script the checks ask for, all answering. */
function siteOk(extra: Record<string, () => Response> = {}): typeof fetch {
  return siteFetch({
    '/': () => page(['<title>Hilltoppers Menu</title>', 'id="menuDisplay"', 'id="scopeAll"'], 50000),
    '/polls': () => page(['Which did you get today?', 'id="lineups"'], 40000),
    '/status': () =>
      page(['<h1>Status</h1>', 'id="status-body"'], 6000, `<script type="module" src="./scripts/status-lib.js?v=${VERSION}"></script>`),
    '/dashboard.html': () => page(['ratings dashboard has moved'], 600),
    '/status-banner.js': () => new Response(`var LIB = './scripts/status-lib.js?v=${VERSION}';`),
    [`/scripts/status-lib.js?v=${VERSION}`]: () => new Response(`const ASSET_VERSION = ${VERSION};`),
    '/resize.js': () => new Response('function resize(){ topping-content(); }'),
    '/menu-all.json': () =>
      jsonResponse({
        updatedAt: new Date().toISOString(),
        days: { [schoolDay(Date.now())]: TODAY_LUNCH }
      }),
    ...extra
  });
}

/** The route table, answering with the shape each page reads. */
function routesOk(): typeof dispatch {
  return (async (request: Request) => {
    const url = new URL(request.url);
    const date = url.searchParams.get('date') || schoolDay(Date.now());
    switch (url.pathname) {
      case '/api/health':
        return jsonResponse({ ok: true });
      case '/api/stats':
        return jsonResponse({
          totalRatings: 12,
          raters: 3,
          catalogue: 40,
          date,
          stations: [{ id: 'classicKitchen' }],
          today: { totalRatings: 2 }
        });
      case '/api/dishes':
        return jsonResponse({ dishes: [{ id: 'sandwich', name: 'Sandwich', count: 3 }] });
      case '/api/ratings':
        return jsonResponse({ ratings: { sandwich: { count: 3, average: 4.1 } } });
      case '/api/votes/day':
        return jsonResponse({ date, open: true, split: { classicKitchen: 4, globalFare: 2 } });
      case '/api/side-scores/day':
        return jsonResponse({
          date,
          scores: { classicKitchen: { n: 2, average: 3 }, globalFare: { n: 1, average: 4 } }
        });
      case '/api/menu/day':
        return jsonResponse({
          date,
          days: { [date]: { lunch: { classicKitchen: ['Soup'], globalFare: ['Rice'] } } }
        });
      case '/api/leaderboard':
        return jsonResponse({ dishes: [{ name: 'Soup', count: 2, average: 4 }], totals: { ratings: 4 } });
      default:
        return jsonResponse({ error: 'not found' }, 404);
    }
  }) as unknown as typeof dispatch;
}

/** The route table, refusing every read the way a spent quota does. */
function routesDown(): typeof dispatch {
  return (async () => jsonResponse({ error: LIMIT_SAID }, 503)) as unknown as typeof dispatch;
}

/** Every route fails once, then answers: the blip a second look is meant to catch. */
function routesBlip(): typeof dispatch {
  const seen = new Set<string>();
  const ok = routesOk();
  return (async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (!seen.has(pathname)) {
      seen.add(pathname);
      return jsonResponse({ error: LIMIT_SAID }, 503);
    }
    return (ok as any)(request);
  }) as unknown as typeof dispatch;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    kvNamespaces: ['STATUS_KV']
  });
  kv = (await mf.getKVNamespace('STATUS_KV')) as unknown as KVNamespace;
});

afterAll(async () => {
  await mf.dispose();
});

describe('GET /status.json', () => {
  // The answer is kept in memory for half a minute; each test starts without it.
  beforeEach(() => resetStatusCache());

  test('answers from KV alone, with open CORS and no caching', async () => {
    const stored = { lastCheckAt: '2026-12-09T14:20Z', open: null, rows: [] };
    await kv.put(STATUS_KEY, JSON.stringify(stored));

    const response = await worker.fetch(new Request('https://example.org/status.json'), env());
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ lastCheckAt: '2026-12-09T14:20Z' });
  });

  test('a missing key is a 404, so the page falls back to its own copy', async () => {
    await kv.delete(STATUS_KEY);
    const response = await worker.fetch(new Request('https://example.org/status.json'), env());
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test('a store that cannot be read is a 503, never a 200', async () => {
    const broken = {
      RATINGS_DB: NO_D1,
      STATUS_KV: {
        get() {
          throw new Error('KV is having a moment');
        }
      }
    } as unknown as StatusEnv;
    const response = await worker.fetch(new Request('https://example.org/status.json'), broken);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'The status file could not be read.' });
  });

  test('only GET is answered', async () => {
    const response = await worker.fetch(
      new Request('https://example.org/status.json', { method: 'POST' }),
      env()
    );
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({ error: 'Only GET is allowed.' });
  });

  // The free plan allows 100,000 KV reads a day, and the alert on 10 December
  // was half of that spent. A visit must therefore cost no read of its own.
  test('a burst of page views shares one KV read', async () => {
    await kv.put(STATUS_KEY, JSON.stringify({ lastCheckAt: '2026-12-09T14:25Z', open: null, rows: [] }));
    resetStatusCache();

    const counter = { gets: 0 };
    const watched = { RATINGS_DB: NO_D1, STATUS_KV: countingKv(kv, counter) } as unknown as StatusEnv;
    for (let visit = 0; visit < 5; visit++) {
      const response = await worker.fetch(new Request('https://example.org/status.json'), watched);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await response.json()).toMatchObject({ lastCheckAt: '2026-12-09T14:25Z' });
    }
    expect(counter.gets).toBe(1);
  });

  test('the tick serves its new answer without a KV read of its own', async () => {
    await kv.delete(STATUS_KEY);
    resetStatusCache();
    await refreshStatus(env(), Date.now(), { fetch: siteOk(), dispatch: routesOk(), gapMs: 0, confirmGapMs: 0 });

    const counter = { gets: 0 };
    const watched = { RATINGS_DB: NO_D1, STATUS_KV: countingKv(kv, counter) } as unknown as StatusEnv;
    const response = await worker.fetch(new Request('https://example.org/status.json'), watched);
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.lastCheckAt).toBeTruthy();
    expect(counter.gets).toBe(0);
  });
});

describe('the build-fresh check', () => {
  // The build writes menu-all.json only when the menu changed, so that file's
  // `updatedAt` is the data's time, not the build's: on 14 December 2026 the
  // nightly build ran, found the same data, committed nothing, and the check
  // said "the file was written 25 hours ago" for a build that had just run. The
  // build now writes `menu-build.json` on every run and the check reads that;
  // until that file exists, the update workflow's own last run stands in.
  type BuiltCheck = { ok: boolean; reason?: string; detail: string };

  const RUNS_URL =
    'https://api.github.com/repos/amos-donn/hilltoppers-menu/actions/workflows/update-menu.yml/runs?per_page=1';

  interface Input {
    /** menu-all.json's own write time. */
    updatedAt?: string;
    /** The stamp file: an object, "junk" for an unreadable answer, or absent. */
    stamp?: { builtAt?: string } | 'junk';
    /** The update workflow's newest run, when GitHub answers. */
    run?: string;
  }

  async function buildCheck(nowIso: string, input: Input = {}): Promise<BuiltCheck> {
    const now = Date.parse(nowIso);
    const day = schoolDay(now);
    const extra: Record<string, () => Response> = {
      '/menu-all.json': () =>
        jsonResponse({
          ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
          days: { [day]: TODAY_LUNCH }
        })
    };
    if (input.stamp !== undefined) {
      extra['/menu-build.json'] = () =>
        input.stamp === 'junk' ? new Response('not json') : jsonResponse(input.stamp);
    }
    const site = siteFetch(extra);
    const stub = (async (from: RequestInfo | URL, init?: RequestInit) => {
      if (String(from) === RUNS_URL) {
        // No answer from GitHub (a rate limit, or a blocked caller) must be read
        // as neither proof of health nor proof of a fault.
        return input.run
          ? jsonResponse({ workflow_runs: [{ created_at: input.run }] })
          : new Response('', { status: 403 });
      }
      return site(from, init);
    }) as unknown as typeof fetch;
    const { checks } = await runChecks({ now, only: ['menu-fresh'], confirmGapMs: 0, fetch: stub });
    const found = checks as unknown as Array<BuiltCheck & { name: string }>;
    const check = found.find((entry) => entry.name === 'build-fresh');
    expect(check, 'the run reports build-fresh').toBeTruthy();
    return check as BuiltCheck;
  }

  test('a build that found no new menu is healthy', async () => {
    // The 14 December tick: the file was written 25 hours earlier, and the build
    // ran 10 hours earlier and committed nothing because nothing had changed.
    const check = await buildCheck('2026-12-14T11:00:00Z', {
      updatedAt: '2026-12-13T09:58:49Z',
      run: '2026-12-14T01:32:00Z'
    });
    expect(check.ok).toBe(true);
    expect(check.reason).toBeUndefined();
    expect(check.detail).toBe('the update workflow last ran 9 hours ago');
  });

  test('the stamp decides, whatever the menu data and the workflow say', async () => {
    const fresh = await buildCheck('2026-12-14T11:00:00Z', {
      updatedAt: '2026-12-11T12:00:00Z',
      stamp: { builtAt: '2026-12-14T10:45:00Z' },
      run: '2026-12-01T00:00:00Z'
    });
    expect(fresh.ok).toBe(true);
    expect(fresh.detail).toBe('the build ran under an hour ago');

    // An old stamp is late even with new menu data and a recent run: the build
    // is what the check watches, and it is not writing its stamp.
    const old = await buildCheck('2026-12-14T11:00:00Z', {
      updatedAt: '2026-12-14T09:00:00Z',
      stamp: { builtAt: '2026-12-13T07:00:00Z' },
      run: '2026-12-14T10:30:00Z'
    });
    expect(old.ok).toBe(false);
    expect(old.reason).toBe('build_stale');
    expect(old.detail).toBe('the build ran 28 hours ago');
  });

  test('no stamp and no run in 26 hours is late', async () => {
    const check = await buildCheck('2026-12-14T11:00:00Z', {
      updatedAt: '2026-12-14T09:00:00Z',
      run: '2026-12-13T08:00:00Z'
    });
    expect(check.ok).toBe(false);
    expect(check.reason).toBe('build_stale');
    expect(check.detail).toBe('the update workflow last ran 27 hours ago');
  });

  test('without a stamp or an answer from GitHub, the file date decides', async () => {
    // A Friday write is not late on Saturday or Sunday afternoon: the hall
    // serves no menu then, so the old file holds all there is.
    for (const nowIso of ['2026-12-12T20:00:00Z', '2026-12-13T20:00:00Z']) {
      const check = await buildCheck(nowIso, { updatedAt: '2026-12-11T12:00:00Z' });
      expect(check.ok, nowIso).toBe(true);
      expect(check.reason).toBeUndefined();
      expect(check.detail).toMatch(/^the file was written [0-9]+ hours ago$/);
    }

    // The same Friday write is late on Monday afternoon: a serving day began.
    const monday = await buildCheck('2026-12-14T20:00:00Z', { updatedAt: '2026-12-11T12:00:00Z' });
    expect(monday.ok).toBe(false);
    expect(monday.reason).toBe('build_stale');
  });

  test('a write inside the last 25 hours is never late, weekday or not', async () => {
    const sunday = await buildCheck('2026-12-13T20:00:00Z', { updatedAt: '2026-12-13T06:00:00Z' });
    expect(sunday.ok).toBe(true);

    // A write on Monday night, checked on Tuesday: a serving day began, but the
    // file is only 18 hours old.
    const tuesday = await buildCheck('2026-12-15T20:00:00Z', { updatedAt: '2026-12-15T02:00:00Z' });
    expect(tuesday.ok).toBe(true);
  });

  test('a missing or unreadable build time is late, as before', async () => {
    const missing = await buildCheck('2026-12-13T20:00:00Z');
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe('build_stale');
    expect(missing.detail).toBe('the file has no build time');

    const junk = await buildCheck('2026-12-13T20:00:00Z', { updatedAt: 'yesterday-ish' });
    expect(junk.ok).toBe(false);
    expect(junk.reason).toBe('build_stale');
  });

  test('an unreadable stamp falls through to the next source', async () => {
    // The stamp file that just landed is not JSON: the workflow run still says
    // the build is healthy, so the check does not go red over a bad file.
    const check = await buildCheck('2026-12-14T11:00:00Z', {
      stamp: 'junk',
      updatedAt: '2026-12-13T09:58:49Z',
      run: '2026-12-14T01:32:00Z'
    });
    expect(check.ok).toBe(true);
    expect(check.detail).toBe('the update workflow last ran 9 hours ago');
  });
});

describe('the daily menu rollover', () => {
  const at = '2026-12-18T05:00Z';
  const now = Date.parse(at);
  const day = '2026-12-18';

  const routeMissingToday = (async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/menu/day') {
      return jsonResponse({ date: day, days: {}, dishes: {} });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as unknown as typeof dispatch;

  async function rolloverRun(whenMs: number, menuDays: Record<string, unknown>) {
    const site = siteFetch({
      '/menu-all.json': () =>
        jsonResponse({
          updatedAt: '2026-12-17T12:00:00Z',
          days: menuDays
        }),
      '/menu-build.json': () =>
        jsonResponse({
          builtAt: new Date(whenMs - 5 * 60_000).toISOString(),
          date: schoolDay(whenMs),
          source: 'worker'
        })
    });
    return runChecks({
      now: whenMs,
      only: ['menu-fresh', 'menu-day'],
      confirmGapMs: 0,
      fetch: site,
      route: routeMissingToday
    });
  }

  test('the missing new day is pending, not an incident, inside the window', async () => {
    const { checks, day: checkedDay } = await rolloverRun(now, { '2026-12-17': TODAY_LUNCH });
    expect(checkedDay).toBe(day);
    const found = checks as any[];
    const menuFresh = found.find((check) => check.name === 'menu-fresh');
    const buildFresh = found.find((check) => check.name === 'build-fresh');
    const menuDay = found.find((check) => check.name === 'menu-day');
    expect(menuFresh).toMatchObject({ ok: false, confirmed: false, rollover: true });
    expect(buildFresh.ok).toBe(true);
    expect(menuDay).toMatchObject({
      ok: false,
      reason: 'bad_shape',
      confirmed: false,
      rollover: true
    });

    const page = buildPayload({ schema: 3, checks, incidents: [] }, new Date(now + 60_000));
    expect(page.incidents).toEqual([]);
    expect(page.open).toBeNull();
    expect(page.rows[0].failed).toBe(0);
    expect(page.rows[0].hard).toBe(0);
    expect(page.rows[0].cells[5]).toMatchObject({ state: 'green' });
  });

  test('the same failures after 06:30Z open the red incidents', async () => {
    const later = Date.parse('2026-12-18T06:35:00Z');
    const { checks } = await rolloverRun(later, { '2026-12-17': TODAY_LUNCH });
    const page = buildPayload({ schema: 3, checks, incidents: [] }, new Date(later));
    expect(page.incidents.map((incident: any) => incident.class).sort()).toEqual([
      'bad_shape',
      'menu_stale'
    ]);
  });

  test('a menu stale since the day before is still an incident at the rollover', async () => {
    const { checks } = await rolloverRun(now, { '2026-12-16': TODAY_LUNCH });
    const page = buildPayload({ schema: 3, checks, incidents: [] }, new Date(now));
    expect(page.incidents.map((incident: any) => incident.class).sort()).toEqual([
      'bad_shape',
      'menu_stale'
    ]);
  });
});

describe('a closed day at the source', () => {
  const day = '2026-12-21';
  const at = '2026-12-21T06:05Z';
  const now = Date.parse(at);
  const detail = `${day} is closed: the dining hall serves no lunch`;

  function closedFetch(menuFile: Record<string, unknown>): typeof fetch {
    return siteFetch({
      '/menu-all.json': () => jsonResponse(menuFile),
      '/menu-build.json': () =>
        jsonResponse({ builtAt: new Date(now - 5 * 60_000).toISOString(), date: day, source: 'worker' })
    });
  }

  const routeNoDay = (async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/menu/day') return jsonResponse({ date: day, days: {}, dishes: {} });
    return jsonResponse({ error: 'not found' }, 404);
  }) as unknown as typeof dispatch;

  test('menu-fresh, build-fresh and menu-day pass with a closed detail', async () => {
    const { checks } = await runChecks({
      now,
      only: ['menu-fresh', 'menu-day'],
      confirmGapMs: 0,
      fetch: closedFetch({
        updatedAt: '2026-12-20T05:02:59.911Z',
        closedDays: [day],
        days: { '2026-12-20': TODAY_LUNCH }
      }),
      route: routeNoDay
    });
    const found = checks as any[];
    const menuFresh = found.find((check) => check.name === 'menu-fresh');
    const buildFresh = found.find((check) => check.name === 'build-fresh');
    const menuDay = found.find((check) => check.name === 'menu-day');
    expect(menuFresh).toMatchObject({ ok: true, closed: true, detail });
    expect(menuFresh.content).toBeUndefined();
    expect(buildFresh).toMatchObject({ ok: true, closed: true, detail });
    expect(menuDay).toMatchObject({ ok: true, closed: true, detail });

    const page = buildPayload({ schema: 3, checks, incidents: [] }, new Date(now));
    expect(page.incidents).toEqual([]);
    expect(page.open).toBeNull();
    expect(page.notes.pending).toBeNull();
    expect(page.notes.closed).toBe(detail);
    expect(page.rows[0].failed).toBe(0);
    expect(page.rows[0].hard).toBe(0);
    expect(page.rows[0].cells[6]).toMatchObject({ state: 'green' });
  });

  test('a genuinely missing weekday still fails as menu_stale and bad_shape', async () => {
    const { checks } = await runChecks({
      now,
      only: ['menu-fresh', 'menu-day'],
      confirmGapMs: 0,
      fetch: closedFetch({
        updatedAt: '2026-12-20T05:02:59.911Z',
        closedDays: [],
        days: { '2026-12-20': TODAY_LUNCH }
      }),
      route: routeNoDay
    });
    const found = checks as any[];
    expect(found.find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: false,
      reason: 'menu_stale'
    });
    expect(found.find((check) => check.name === 'menu-day')).toMatchObject({
      ok: false,
      reason: 'bad_shape'
    });
  });
});

describe('a closure day at the rollover', () => {
  const routeNoDay = (async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/menu/day') {
      return jsonResponse({
        date: url.searchParams.get('date') || '',
        days: {},
        dishes: {}
      });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as unknown as typeof dispatch;

  async function closureRun(
    whenIso: string,
    menuFile: Record<string, unknown>,
    builtAt: string
  ) {
    const when = Date.parse(whenIso);
    const site = siteFetch({
      '/menu-all.json': () => jsonResponse(menuFile),
      '/menu-build.json': () =>
        jsonResponse({ builtAt, date: schoolDay(when), source: 'worker' })
    });
    const { checks } = await runChecks({
      now: when,
      only: ['menu-fresh', 'menu-day'],
      confirmGapMs: 0,
      fetch: site,
      route: routeNoDay
    });
    return { checks, page: buildPayload({ schema: 3, checks, incidents: [] }, new Date(when + 60_000)) };
  }

  test('the first closure day is pending until the scrape records it, then passes closed', async () => {
    const day = '2026-12-21';
    const detail = `${day} is closed: the dining hall serves no lunch`;
    const days = { '2026-12-20': TODAY_LUNCH };

    const before = await closureRun(
      '2026-12-21T05:00:00Z',
      { updatedAt: '2026-12-20T05:02:59.911Z', closedDays: [], days },
      '2026-12-21T04:57:00Z'
    );
    const pending = before.checks as any[];
    expect(pending.find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: false,
      confirmed: false,
      rollover: true
    });
    expect(pending.find((check) => check.name === 'menu-day')).toMatchObject({
      ok: false,
      reason: 'bad_shape',
      confirmed: false,
      rollover: true
    });
    expect(before.page.incidents).toEqual([]);
    expect(before.page.open).toBeNull();
    expect(before.page.rows[0].failed).toBe(0);
    expect(before.page.rows[0].hard).toBe(0);
    expect(before.page.rows[0].cells[5]).toMatchObject({ state: 'green' });

    const after = await closureRun(
      '2026-12-21T05:05:00Z',
      { updatedAt: '2026-12-21T05:02:59.911Z', closedDays: [day], days },
      '2026-12-21T05:02:59.911Z'
    );
    const passed = after.checks as any[];
    expect(passed.find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: true,
      closed: true,
      detail
    });
    expect(passed.find((check) => check.name === 'menu-day')).toMatchObject({
      ok: true,
      closed: true,
      detail
    });
    expect(after.page.incidents).toEqual([]);
    expect(after.page.notes.pending).toBeNull();
    expect(after.page.notes.closed).toBe(detail);
    expect(after.page.rows[0].failed).toBe(0);
    expect(after.page.rows[0].hard).toBe(0);
    expect(after.page.rows[0].cells[5]).toMatchObject({ state: 'green' });
  });

  test('a two-day closure streak is pending at the first check and passes closed after the scrape', async () => {
    const day = '2026-12-22';
    const detail = `${day} is closed: the dining hall serves no lunch`;
    const days = { '2026-12-20': TODAY_LUNCH };
    const staleFile = {
      updatedAt: '2026-12-21T05:02:59.911Z',
      closedDays: ['2026-12-21'],
      days
    };

    const before = await closureRun('2026-12-22T05:00:00Z', staleFile, '2026-12-22T04:57:00Z');
    const pending = before.checks as any[];
    expect(pending.find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: false,
      confirmed: false,
      rollover: true
    });
    expect(pending.find((check) => check.name === 'menu-day')).toMatchObject({
      ok: false,
      reason: 'bad_shape',
      confirmed: false,
      rollover: true
    });
    expect(before.page.incidents).toEqual([]);
    expect(before.page.open).toBeNull();
    expect(before.page.rows[0].failed).toBe(0);
    expect(before.page.rows[0].hard).toBe(0);
    expect(before.page.rows[0].cells[5]).toMatchObject({ state: 'green' });

    const after = await closureRun(
      '2026-12-22T05:05:00Z',
      {
        updatedAt: '2026-12-22T05:02:59.873Z',
        closedDays: ['2026-12-21', day],
        days
      },
      '2026-12-22T05:02:59.873Z'
    );
    expect((after.checks as any[]).find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: true,
      closed: true,
      detail
    });
    expect(after.page.incidents).toEqual([]);
    expect(after.page.notes.pending).toBeNull();
    expect(after.page.notes.closed).toBe(detail);
    expect(after.page.rows[0].cells[5]).toMatchObject({ state: 'green' });

    const late = await closureRun('2026-12-22T06:35:00Z', staleFile, '2026-12-22T04:57:00Z');
    expect(late.page.incidents.map((incident: any) => incident.class).sort()).toEqual([
      'bad_shape',
      'menu_stale'
    ]);
  });

  test('after a scrape, a missing weekday with no closed record still fails', async () => {
    const day = '2026-12-22';
    const after = await closureRun(
      '2026-12-22T05:05:00Z',
      {
        updatedAt: '2026-12-21T05:02:59.911Z',
        closedDays: ['2026-12-21'],
        days: { '2026-12-20': TODAY_LUNCH }
      },
      '2026-12-22T05:02:59.873Z'
    );
    const found = after.checks as any[];
    expect(found.find((check) => check.name === 'menu-fresh')).toMatchObject({
      ok: false,
      reason: 'menu_stale',
      rollover: false
    });
    expect(found.find((check) => check.name === 'menu-day')).toMatchObject({
      ok: false,
      reason: 'bad_shape',
      rollover: false
    });
    expect(after.page.incidents.map((incident: any) => incident.class).sort()).toEqual([
      'bad_shape',
      'menu_stale'
    ]);
    expect(after.page.rows[0].failed).toBeGreaterThan(0);
    expect(after.page.rows[0].hard).toBeGreaterThan(0);
    expect(after.page.rows[0].cells[5]).toMatchObject({ state: 'red', reason: 'failed' });
  });
});

describe('the five-minute tick', () => {
  // No waiting in tests: the two gaps are what the tick sleeps for.
  const quick = { gapMs: 0, confirmGapMs: 0 };

  test('records every check and leaves the page fresh', async () => {
    await kv.delete(STATUS_KEY);
    const before = Date.now();
    const result = await refreshStatus(env(), Date.now(), {
      fetch: siteOk(),
      dispatch: routesOk(),
      ...quick
    });
    const expected = CHECKS.flatMap((def: any) => def.names || [def.name]).length;

    expect(result.checks).toBe(expected);
    expect(result.failed).toBe(0);
    expect(result.open).toBeNull();

    const stored = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(Date.parse(stored.lastCheckAt)).toBeGreaterThanOrEqual(before - 60_000);
    expect(stored.lastCheckAt.endsWith('Z')).toBe(true);
    expect(stored.rows.length).toBeGreaterThan(40);
    expect(stored.rows[0].made).toBe(expected);
    expect(stored.rows[0].failed).toBe(0);
    expect(stored.windows[0].made).toBe(expected);
    expect(stored.incidents).toEqual([]);
    expect(stored.open).toBeNull();

    const hour = new Date(stored.lastCheckAt).getUTCHours();
    expect(stored.rows[0].cells[hour]).toMatchObject({ state: 'green', checked: true });
  });

  test('a refused database read opens one incident the banner can read', async () => {
    await kv.delete(STATUS_KEY);
    const result = await refreshStatus(env(), Date.now(), {
      fetch: siteOk(),
      dispatch: routesDown(),
      ...quick
    });

    expect(result.failed).toBeGreaterThan(0);
    expect(result.open).toBeTruthy();

    const stored = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(stored.incidents).toHaveLength(1);
    expect(stored.incidents[0].class).toBe('d1_read_limit');
    expect(stored.incidents[0].end).toBeNull();
    expect(stored.open.part).toBe('Account');
    expect(stored.open.short).toBe(CLASSES.d1_read_limit.short);
    // The four plain lines are in the stored incident, not only in the page code.
    expect(stored.incidents[0].what).toBeTruthy();
    expect(stored.incidents[0].means).toBeTruthy();
    expect(stored.incidents[0].works).toBeTruthy();
    expect(stored.incidents[0].next).toBeTruthy();

    // The page draws the incident from this file, and the bar from `open`.
    const served = await worker.fetch(new Request('https://example.org/status.json'), env());
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({ open: { short: CLASSES.d1_read_limit.short } });
  });

  test('one failing look is not enough to raise a banner', async () => {
    await kv.delete(STATUS_KEY);
    const result = await refreshStatus(env(), Date.now(), {
      fetch: siteOk(),
      dispatch: routesBlip(),
      ...quick
    });

    expect(result.open).toBeNull();
    const stored = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(stored.incidents).toEqual([]);
    expect(stored.open).toBeNull();
  });

  test('the run reads a counted number of rows, and the count has a ceiling', () => {
    // The number is the sum of what each route says it reads. A check that is
    // added without counting its reads fails here instead of on the bill.
    const summed = CHECKS.filter((def: any) => def.kind === 'route').reduce(
      (total: number, def: any) => total + (Number(def.rows) || 0),
      0
    );
    expect(summed).toBe(RUN_ROWS);
    expect(RUN_ROWS * 288).toBeLessThan(5_000_000 * 0.02);
  });

  test('the first tick keeps the hourly bars the Action already wrote', async () => {
    await kv.delete(STATUS_KEY);
    const seed = buildPayload(
      {
        schema: 2,
        checks: [{ name: 'site', at: '2026-09-25T10:00Z', ok: false, status: 0, ms: 5, body: 'x' }],
        incidents: []
      },
      new Date()
    );
    const seeded = siteOk({ '/status-page.json': () => jsonResponse(seed) });

    await refreshStatus(env(), Date.now(), { fetch: seeded, dispatch: routesOk(), ...quick });
    const stored = (await kv.get(STATUS_KEY, 'json')) as any;

    expect(stored.rows.length).toBe(seed.rows.length);
    const old = stored.rows.find((row: any) => row.day === '2026-09-25');
    expect(old).toBeTruthy();
    expect(old.cells[10]).toMatchObject({ state: 'red' });
    expect(stored.firstCheckAt).toBe('2026-09-25T10:00Z');
    expect(stored.archiveStart).toBe('2026-09-25');
  });

  test('a later good run closes the incident it opened', async () => {
    await kv.delete(STATUS_KEY);
    await refreshStatus(env(), Date.now(), { fetch: siteOk(), dispatch: routesDown(), ...quick });
    const opened = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(opened.open).not.toBeNull();

    await refreshStatus(env(), Date.now(), { fetch: siteOk(), dispatch: routesOk(), ...quick });
    const closed = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(closed.open).toBeNull();
    expect(closed.incidents[0].end).toBeTruthy();
  });
});
