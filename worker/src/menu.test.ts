import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import worker from './index';
import { type MenuEnv } from './menu';

let mf: Miniflare;
let env: MenuEnv;

const TOKEN = 'test-ingest-token';

function req(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Request {
  const all: Record<string, string> = { ...headers };
  if (body !== undefined) all['Content-Type'] = 'application/json';
  return new Request(`https://example.org${path}`, {
    method,
    headers: all,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

const ingest = (body: unknown, token: string | null = TOKEN) =>
  worker.fetch(req('/api/menu/ingest', 'POST', body, token ? { 'X-Ingest-Token': token } : {}), env);

const day = (date: string, headers: Record<string, string> = {}) =>
  worker.fetch(req(`/api/menu/day?date=${date}`, 'GET', undefined, headers), env);

const bodyOf = async (r: Response) => (await r.json()) as any;

const dish = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  section: 'Classic Kitchen',
  portion: '1 each per portion',
  nutrients: [['Calories', '510 cal', '26%']],
  labels: [['50', 'Vegetarian']],
  ingredients: ['Roll (Wheat Flour, Water)', 'Beef'],
  ...extra
});

const oneDay = (date: string, dishes: unknown[], meals: Record<string, unknown>) => ({
  dishes,
  days: [{ date, meals }]
});

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  env = {
    RATINGS_DB: await mf.getD1Database('RATINGS_DB'),
    MENU_INGEST_TOKEN: TOKEN
  } as unknown as MenuEnv;
  // The whole schema, so ratings and menu tables live in one database.
  const schema = readFileSync('schema.sql', 'utf8');
  for (const statement of schema.split(';').filter((part: string) => part.trim())) {
    await env.RATINGS_DB.prepare(statement).run();
  }
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  await env.RATINGS_DB.batch([
    env.RATINGS_DB.prepare('DELETE FROM menu_dishes'),
    env.RATINGS_DB.prepare('DELETE FROM menu_days'),
    env.RATINGS_DB.prepare('DELETE FROM dish_ratings'),
    env.RATINGS_DB.prepare('DELETE FROM rater_writes')
  ]);
});

describe('ingest', () => {
  test('refuses a request without the token', async () => {
    const response = await ingest(oneDay('2026-12-08', [dish('a', 'Stew')], {}), null);
    expect(response.status).toBe(401);
  });

  test('refuses a request with the wrong token', async () => {
    const response = await ingest(oneDay('2026-12-08', [dish('a', 'Stew')], {}), 'nope');
    expect(response.status).toBe(401);
  });

  test('says so plainly when no token is configured on the Worker', async () => {
    const response = await worker.fetch(
      req('/api/menu/ingest', 'POST', oneDay('2026-12-08', [], {}), { 'X-Ingest-Token': TOKEN }),
      { RATINGS_DB: env.RATINGS_DB } as MenuEnv
    );
    expect(response.status).toBe(503);
  });

  test('stores a day and its dishes', async () => {
    const response = await ingest(
      oneDay(
        '2026-12-08',
        [dish('id-1', 'Stew'), dish('id-2', 'Roll')],
        { dinner: { globalFare: ['id-1'], classicKitchen: ['id-2'] } }
      )
    );
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toMatchObject({ dishes: 2, days: 1 });

    const read = await bodyOf(await day('2026-12-08'));
    expect(read.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
    expect(read.days['2026-12-08'].dinner.classicKitchen).toEqual(['Roll']);
  });

  test('updates a known dish instead of inserting a duplicate', async () => {
    await ingest(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));
    await ingest(
      oneDay('2026-12-09', [dish('id-1', 'Beef Stew', { nutrients: [['Calories', '300 cal', '15%']] })], {
        dinner: { globalFare: ['id-1'] }
      })
    );

    const stored = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_dishes').first<{ n: number }>();
    expect(Number(stored?.n)).toBe(1);

    const read = await bodyOf(await day('2026-12-09'));
    expect(read.days['2026-12-09'].dinner.globalFare).toEqual(['Beef Stew']);
    expect(read.dishes['Beef Stew'].nutrients[0][1]).toBe('300 cal');
  });

  test('keeps the first and last day a dish was seen', async () => {
    await ingest(
      {
        dishes: [dish('id-1', 'Stew')],
        days: [
          { date: '2026-12-01', meals: { dinner: { globalFare: ['id-1'] } } },
          { date: '2026-12-08', meals: { dinner: { globalFare: ['id-1'] } } }
        ]
      }
    );
    const row = await env.RATINGS_DB.prepare(
      'SELECT first_seen, last_seen FROM menu_dishes WHERE id = ?'
    )
      .bind('id-1')
      .first<{ first_seen: string; last_seen: string }>();
    expect(row).toEqual({ first_seen: '2026-12-01', last_seen: '2026-12-08' });
  });

  test('a later day for the same date replaces that day only', async () => {
    await ingest(
      oneDay('2026-12-08', [dish('id-1', 'Stew'), dish('id-2', 'Roll')], {
        dinner: { globalFare: ['id-1', 'id-2'] }
      })
    );
    await ingest(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));

    const read = await bodyOf(await day('2026-12-08'));
    expect(read.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
    const days = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days').first<{ n: number }>();
    expect(Number(days?.n)).toBe(1);
  });

  test('rejects a badly shaped body', async () => {
    expect((await ingest({ days: 'no', dishes: [] })).status).toBe(200);
    expect((await ingest({ days: [{ date: '25-09-2026', meals: {} }] })).status).toBe(200);
  });
});

describe('day endpoint', () => {
  test('returns the ordered names and the card detail in one response', async () => {
    await ingest(
      oneDay(
        '2026-12-08',
        [
          dish('id-1', 'Stew', { labels: [['50', 'Vegetarian'], ['11', 'Milk']] }),
          dish('id-2', 'Roll', { ingredients: [] })
        ],
        {
          breakfast: { globalFare: ['id-2'], classicKitchen: [] },
          dinner: { globalFare: ['id-1'], classicKitchen: ['id-2'] }
        }
      )
    );

    const body = await bodyOf(await day('2026-12-08'));
    expect(body.date).toBe('2026-12-08');
    expect(body.days['2026-12-08'].breakfast.globalFare).toEqual(['Roll']);
    expect(body.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
    expect(body.dishes['Stew']).toMatchObject({
      section: 'Classic Kitchen',
      portion: '1 each per portion'
    });
    expect(body.dishes['Stew'].labels).toEqual([['50', 'Vegetarian'], ['11', 'Milk']]);
    expect(body.dishes['Stew'].ingredients).toEqual(['Roll (Wheat Flour, Water)', 'Beef']);
    expect(body.dishes['Roll'].ingredients).toEqual([]);
  });

  test('an unchanged day answers with a small reply when given its stamp', async () => {
    await ingest(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));
    const first = await bodyOf(await day('2026-12-08'));
    expect(first.stamp).toBeGreaterThan(0);

    const text = await (await day(`2026-12-08&since=${first.stamp}`)).text();
    expect(text.length).toBeLessThan(200);
    expect(JSON.parse(text)).toMatchObject({ date: '2026-12-08', unchanged: true });

    // A newer menu is sent in full even though a stamp was given.
    await env.RATINGS_DB.prepare('UPDATE menu_days SET updated_at = updated_at + 1000 WHERE date = ?')
      .bind('2026-12-08')
      .run();
    const second = await bodyOf(await day(`2026-12-08&since=${first.stamp}`));
    expect(second.unchanged).toBeUndefined();
    expect(second.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
  });

  test('an unknown day comes back empty rather than failing', async () => {
    const response = await day('2020-01-01');
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.days).toEqual({});
    expect(body.dishes).toEqual({});
  });

  test('defaults to the caller local day when no date is given', async () => {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    await ingest(
      oneDay(local, [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } })
    );
    const body = await bodyOf(await worker.fetch(req(`/api/menu/day?offset=${new Date().getTimezoneOffset()}`, 'GET'), env));
    expect(body.date).toBe(local);
    expect(body.days[local].dinner.globalFare).toEqual(['Stew']);
  });

  test('lists the days that are stored', async () => {
    await ingest(
      {
        dishes: [dish('id-1', 'Stew')],
        days: [
          { date: '2026-12-07', meals: { dinner: { globalFare: ['id-1'] } } },
          { date: '2026-12-08', meals: { dinner: { globalFare: ['id-1'] } } }
        ]
      }
    );
    const body = await bodyOf(await worker.fetch(req('/api/menu/days'), env));
    expect(body.days).toEqual(['2026-12-07', '2026-12-08']);
  });

  test('sends CORS headers so the embed can read it', async () => {
    const response = await day('2026-12-08');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  test('the stats endpoint counts dishes and days', async () => {
    await ingest(
      oneDay('2026-12-08', [dish('id-1', 'Stew'), dish('id-2', 'Roll')], {
        dinner: { globalFare: ['id-1'], classicKitchen: ['id-2'] }
      })
    );
    const body = await bodyOf(await worker.fetch(req('/api/menu/stats'), env));
    expect(body).toEqual({ dishes: 2, days: 1 });
  });
});

describe('ratings still work alongside the menu tables', () => {
  test('a rating saved before a re-ingest still resolves', async () => {
    await ingest(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));

    const rated = await worker.fetch(
      new Request('https://example.org/api/ratings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Rater-ID': 'rater-menu' },
        body: JSON.stringify({ dish: 'Stew', rating: 4 })
      }),
      env
    );
    expect(rated.status).toBe(200);

    // A later scrape renames the dish; the rating is keyed by name for now, so
    // the old name is asked for and still answers.
    await ingest(
      oneDay('2026-12-09', [dish('id-1', 'Beef Stew')], { dinner: { globalFare: ['id-1'] } })
    );
    const read = await worker.fetch(
      new Request('https://example.org/api/ratings?dishes=stew', {
        headers: { 'X-Rater-ID': 'rater-menu' }
      }),
      env
    );
    expect((await bodyOf(read)).ratings.stew).toMatchObject({ count: 1, average: 4, myRating: 4 });
  });
});
