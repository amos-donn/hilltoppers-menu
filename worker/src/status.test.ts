/**
 * The status checks as the Worker runs them.
 *
 * The point of these tests is the split the page depends on: the tick needs the
 * network, and the answer must not. So `/status.json` is exercised with a
 * database handle that throws if anything touches it, and the tick is given a
 * stubbed site and a stubbed route table so no test leaves the machine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import worker from './index';
import { STATUS_KEY, refreshStatus, type StatusEnv } from './status';
import { dispatch } from './dispatch';
import { SITE_ORIGIN, buildPayload } from '../../scripts/status-lib.js';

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
 * The site, stubbed. The keys are paths under SITE_ORIGIN, which itself carries
 * the repository prefix, so the match is on the whole URL.
 */
function siteFetch(routes: Record<string, () => Response> = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const path = Object.keys(routes).find((key) => url === `${SITE_ORIGIN}${key}`);
    if (path) return routes[path]();
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
}

/** The three pages and the saved menu, all answering. */
function siteOk(extra: Record<string, () => Response> = {}): typeof fetch {
  return siteFetch({
    '/': () => new Response('<html>menu</html>'),
    '/polls': () => new Response('<html>polls</html>'),
    '/status': () => new Response('<html>status</html>'),
    '/menu-all.json': () => new Response(null, { status: 200 }),
    [`/menu.json`]: () => jsonResponse({ days: { [schoolDay(Date.now())]: TODAY_LUNCH } }),
    ...extra
  });
}

/** The route table, answering. */
function routesOk(): typeof dispatch {
  return (async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/dishes') {
      return jsonResponse({ dishes: [{ name: 'Soup', count: 2, average: 4 }] });
    }
    return jsonResponse({ ok: true });
  }) as unknown as typeof dispatch;
}

/** The route table, refusing every read the way a spent quota does. */
function routesDown(): typeof dispatch {
  return (async () => jsonResponse({ error: LIMIT_SAID }, 503)) as unknown as typeof dispatch;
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
});

describe('the five-minute tick', () => {
  test('records the thirteen checks and leaves the page fresh', async () => {
    await kv.delete(STATUS_KEY);
    const before = Date.now();
    const result = await refreshStatus(env(), Date.now(), {
      fetch: siteOk(),
      dispatch: routesOk(),
      gapMs: 0
    });

    expect(result.checks).toBe(13);
    expect(result.failed).toBe(0);
    expect(result.open).toBeNull();

    const stored = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(Date.parse(stored.lastCheckAt)).toBeGreaterThanOrEqual(before - 60_000);
    expect(stored.lastCheckAt.endsWith('Z')).toBe(true);
    expect(stored.rows.length).toBeGreaterThan(40);
    expect(stored.rows[0].made).toBe(13);
    expect(stored.rows[0].failed).toBe(0);
    expect(stored.windows[0].made).toBe(13);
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
      gapMs: 0
    });

    expect(result.failed).toBeGreaterThan(0);
    expect(result.open).toBeTruthy();

    const stored = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(stored.incidents).toHaveLength(1);
    expect(stored.incidents[0].class).toBe('d1_read_limit');
    expect(stored.incidents[0].end).toBeNull();
    expect(stored.open.part).toBe('Account');
    expect(stored.open.short).toBe('Over the daily read limit');

    // The page draws the incident from this file, and the bar from `open`.
    const served = await worker.fetch(new Request('https://example.org/status.json'), env());
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({ open: { short: 'Over the daily read limit' } });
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

    await refreshStatus(env(), Date.now(), { fetch: seeded, dispatch: routesOk(), gapMs: 0 });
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
    await refreshStatus(env(), Date.now(), { fetch: siteOk(), dispatch: routesDown(), gapMs: 0 });
    const opened = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(opened.open).not.toBeNull();

    await refreshStatus(env(), Date.now(), { fetch: siteOk(), dispatch: routesOk(), gapMs: 0 });
    const closed = (await kv.get(STATUS_KEY, 'json')) as any;
    expect(closed.open).toBeNull();
    expect(closed.incidents[0].end).toBeTruthy();
  });
});
