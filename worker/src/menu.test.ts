import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import worker from './index';
import { storeMenu, type MenuEnv } from './menu';
import { legacyId, payloadFromArchive, payloadFromFile, syncMenu } from './sync';

let mf: Miniflare;
let env: MenuEnv;

function req(path: string, method = 'GET', body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request(`https://example.org${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

const store = (body: unknown) => storeMenu(env, body as { days?: unknown; dishes?: unknown });

const day = (date: string) => worker.fetch(req(`/api/menu/day?date=${date}`), env);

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

/** A fetch that answers only the routes it is given, so a read is visible. */
function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input).split('?')[0];
    const make = routes[url];
    if (!make) return new Response('not found', { status: 404 });
    return make();
  }) as unknown as typeof fetch;
}

const json = (value: unknown) => () =>
  new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const gzip = (value: unknown) => () => new Response(gzipSync(Buffer.from(JSON.stringify(value))));

const FILE_URL = 'https://test.example/menu.json';
const ARCHIVE_URL = 'https://test.example/archive.json.gz';

const syncEnv: MenuEnv = {
  get RATINGS_DB() {
    return env.RATINGS_DB;
  },
  MENU_FILE_URL: FILE_URL,
  MENU_ARCHIVE_URL: ARCHIVE_URL
} as MenuEnv;

const dayFile = {
  updatedAt: '2026-12-09T11:00:00.000Z',
  menuDate: '2026-12-09',
  days: {
    '2026-12-09': {
      lunch: { globalFare: [{ id: 'g1', name: 'Chicken Bowl' }], classicKitchen: [] }
    }
  },
  dishes: {
    'Chicken Bowl': {
      id: 'g1',
      section: 'Global Fare',
      portion: '1 bowl',
      nutrients: [['Calories', '520 cal', '26%']],
      labels: [['11', 'Milk']],
      ingredients: ['Chicken', 'Rice']
    }
  }
};

const archiveFile = {
  days: {
    '2026-09-25': {
      breakfast: { globalFare: ['Toast'], classicKitchen: ['Eggs'] },
      lunch: { globalFare: [], classicKitchen: [] },
      dinner: { globalFare: ['Toast'], classicKitchen: [] }
    },
    '2026-09-26': {
      breakfast: { globalFare: ['Toast'], classicKitchen: [] },
      lunch: { globalFare: [], classicKitchen: [] },
      dinner: { globalFare: [], classicKitchen: [] }
    }
  },
  dishes: {
    Toast: {
      name: 'Toast',
      section: 'Global Fare',
      portion: '1 slice',
      nutrients: [['Calories', '80 cal', '4%']],
      labels: [],
      ingredients: ['Bread']
    }
  }
};

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  env = { RATINGS_DB: await mf.getD1Database('RATINGS_DB') } as unknown as MenuEnv;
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

describe('store', () => {
  test('stores a day and its dishes', async () => {
    const result = await store(
      oneDay('2026-12-08', [dish('id-1', 'Stew'), dish('id-2', 'Roll')], {
        dinner: { globalFare: ['id-1'], classicKitchen: ['id-2'] }
      })
    );
    expect(result).toMatchObject({ dishes: 2, days: 1 });
    expect(result.statements).toBeLessThanOrEqual(3);

    const read = await bodyOf(await day('2026-12-08'));
    expect(read.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
    expect(read.days['2026-12-08'].dinner.classicKitchen).toEqual(['Roll']);
  });

  test('updates a known dish instead of inserting a duplicate', async () => {
    await store(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));
    await store(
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
    await store({
      dishes: [dish('id-1', 'Stew')],
      days: [
        { date: '2026-12-01', meals: { dinner: { globalFare: ['id-1'] } } },
        { date: '2026-12-08', meals: { dinner: { globalFare: ['id-1'] } } }
      ]
    });
    const row = await env.RATINGS_DB.prepare(
      'SELECT first_seen, last_seen FROM menu_dishes WHERE id = ?'
    )
      .bind('id-1')
      .first<{ first_seen: string; last_seen: string }>();
    expect(row).toEqual({ first_seen: '2026-12-01', last_seen: '2026-12-08' });
  });

  test('a later day for the same date replaces that day only', async () => {
    await store(
      oneDay('2026-12-08', [dish('id-1', 'Stew'), dish('id-2', 'Roll')], {
        dinner: { globalFare: ['id-1', 'id-2'] }
      })
    );
    await store(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));

    const read = await bodyOf(await day('2026-12-08'));
    expect(read.days['2026-12-08'].dinner.globalFare).toEqual(['Stew']);
    const days = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days').first<{ n: number }>();
    expect(Number(days?.n)).toBe(1);
  });

  test('a badly shaped body writes nothing', async () => {
    expect(await store({ days: 'no', dishes: [] })).toMatchObject({ days: 0, dishes: 0, statements: 0 });
    expect(await store({ days: [{ date: '25-09-2026', meals: {} }] })).toMatchObject({ days: 0, dishes: 0 });
  });

  test('a dish keeps the station and meal it was last served under', async () => {
    await store({
      dishes: [dish('id-1', 'Stew')],
      days: [
        { date: '2026-12-01', meals: { lunch: { globalFare: ['id-1'] } } },
        { date: '2026-12-08', meals: { dinner: { classicKitchen: ['id-1'] } } }
      ]
    });
    const row = await env.RATINGS_DB.prepare('SELECT meal, station FROM menu_dishes WHERE id = ?')
      .bind('id-1')
      .first<{ meal: string; station: string }>();
    expect(row).toEqual({ meal: 'dinner', station: 'classicKitchen' });
  });
});

describe('write path', () => {
  test('there is no HTTP route that writes the menu', async () => {
    const response = await worker.fetch(
      req('/api/menu/ingest', 'POST', oneDay('2026-12-08', [dish('id-1', 'Stew')], {})),
      env
    );
    expect(response.status).not.toBe(200);
    const days = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days').first<{ n: number }>();
    expect(Number(days?.n)).toBe(0);
  });
});

describe('sync', () => {
  test('reads the one-day file into days, dishes and detail', () => {
    const payload = payloadFromFile(dayFile);
    expect(payload).not.toBeNull();
    expect(payload!.days).toEqual([
      { date: '2026-12-09', meals: { lunch: { globalFare: ['g1'] } } }
    ]);
    expect(payload!.dishes).toEqual([
      {
        id: 'g1',
        name: 'Chicken Bowl',
        section: 'Global Fare',
        portion: '1 bowl',
        nutrients: [['Calories', '520 cal', '26%']],
        labels: [['11', 'Milk']],
        ingredients: ['Chicken', 'Rice']
      }
    ]);
  });

  test('a file with no days is refused, not written', () => {
    expect(payloadFromFile(null)).toBeNull();
    expect(payloadFromFile({ days: {} })).toBeNull();
    expect(payloadFromFile({ days: { '2026-12-09': {} } })).toBeNull();
  });

  test('the archive keeps stable ids from the dish names', () => {
    expect(legacyId('Chicken Bowl')).toBe('legacy-chicken-bowl');
    const payload = payloadFromArchive(archiveFile);
    expect(payload!.days).toHaveLength(2);
    expect(payload!.days[0].meals.breakfast).toEqual({
      globalFare: ['legacy-toast'],
      classicKitchen: ['legacy-eggs']
    });
    expect(payload!.dishes.find((entry) => entry.id === 'legacy-toast')).toMatchObject({
      name: 'Toast',
      portion: '1 slice'
    });
  });

  test('the cron fills D1 from the public file alone', async () => {
    // No archive route: a missing archive costs the history, not the day.
    const result = await syncMenu(
      syncEnv,
      fakeFetch({ [FILE_URL]: json(dayFile) })
    );
    expect(result).toMatchObject({ file: true, replayed: false, days: 1, dishes: 1 });
    expect(result.error).toMatch(/404/);

    const read = await bodyOf(await day('2026-12-09'));
    expect(read.days['2026-12-09'].lunch.globalFare).toEqual(['Chicken Bowl']);
    expect(read.dishes['Chicken Bowl'].nutrients[0][1]).toBe('520 cal');
    expect(read.dishes['Chicken Bowl'].ingredients).toEqual(['Chicken', 'Rice']);
  });

  test('a fresh database replays the archive before the file', async () => {
    const result = await syncMenu(
      syncEnv,
      fakeFetch({ [FILE_URL]: json(dayFile), [ARCHIVE_URL]: gzip(archiveFile) })
    );
    expect(result).toMatchObject({ file: true, replayed: true, days: 3 });

    const days = await bodyOf(await worker.fetch(req('/api/menu/days'), env));
    expect(days.days).toEqual(['2026-09-25', '2026-09-26', '2026-12-09']);
  });

  test('a long archive goes in a slice per run, and the next run carries on', async () => {
    const days: Record<string, unknown> = {};
    for (let index = 1; index <= 12; index += 1) {
      const date = `2026-09-${String(index).padStart(2, '0')}`;
      days[date] = {
        lunch: { globalFare: ['Toast'], classicKitchen: [] },
        dinner: { globalFare: [], classicKitchen: [] }
      };
    }
    const bigArchive = { days, dishes: archiveFile.dishes };
    const first = await syncMenu(
      syncEnv,
      fakeFetch({ [FILE_URL]: json(dayFile), [ARCHIVE_URL]: gzip(bigArchive) })
    );
    expect(first.replayed).toBe(true);
    expect(first.archiveDays).toBe(12);
    expect(first.pending).toBe(2);
    expect(first.days).toBe(11);

    const second = await syncMenu(
      syncEnv,
      fakeFetch({ [FILE_URL]: json(dayFile), [ARCHIVE_URL]: gzip(bigArchive) })
    );
    expect(second.replayed).toBe(true);
    expect(second.pending).toBe(0);

    const stored = await bodyOf(await worker.fetch(req('/api/menu/days'), env));
    expect(stored.days).toHaveLength(13);
  });

  test('the archive is not read again once D1 has days', async () => {
    await syncMenu(syncEnv, fakeFetch({ [FILE_URL]: json(dayFile), [ARCHIVE_URL]: gzip(archiveFile) }));
    const second = await syncMenu(syncEnv, fakeFetch({ [FILE_URL]: json(dayFile) }));
    expect(second.replayed).toBe(false);
    expect(second.days).toBe(1);
  });

  test('a broken file fails loudly and leaves D1 as it was', async () => {
    await expect(
      syncMenu(syncEnv, fakeFetch({ [FILE_URL]: json({ days: null }) }))
    ).rejects.toThrow(/no usable days/);
    const days = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days').first<{ n: number }>();
    expect(Number(days?.n)).toBe(0);
  });
});

describe('day endpoint', () => {
  test('returns the ordered names and the card detail in one response', async () => {
    await store(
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
    await store(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));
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
    await store(oneDay(local, [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));
    const body = await bodyOf(
      await worker.fetch(req(`/api/menu/day?offset=${new Date().getTimezoneOffset()}`), env)
    );
    expect(body.date).toBe(local);
    expect(body.days[local].dinner.globalFare).toEqual(['Stew']);
  });

  test('lists the days that are stored', async () => {
    await store({
      dishes: [dish('id-1', 'Stew')],
      days: [
        { date: '2026-12-07', meals: { dinner: { globalFare: ['id-1'] } } },
        { date: '2026-12-08', meals: { dinner: { globalFare: ['id-1'] } } }
      ]
    });
    const body = await bodyOf(await worker.fetch(req('/api/menu/days'), env));
    expect(body.days).toEqual(['2026-12-07', '2026-12-08']);
  });

  test('sends CORS headers so the embed can read it', async () => {
    const response = await day('2026-12-08');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  test('the stats endpoint counts dishes and days', async () => {
    await store(
      oneDay('2026-12-08', [dish('id-1', 'Stew'), dish('id-2', 'Roll')], {
        dinner: { globalFare: ['id-1'], classicKitchen: ['id-2'] }
      })
    );
    const body = await bodyOf(await worker.fetch(req('/api/menu/stats'), env));
    expect(body).toMatchObject({ dishes: 2, days: 1 });
  });
});

describe('ratings still work alongside the menu tables', () => {
  test('a rating saved before a menu sync still resolves', async () => {
    await store(oneDay('2026-12-08', [dish('id-1', 'Stew')], { dinner: { globalFare: ['id-1'] } }));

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
    await store(oneDay('2026-12-09', [dish('id-1', 'Beef Stew')], { dinner: { globalFare: ['id-1'] } }));
    const read = await worker.fetch(
      new Request('https://example.org/api/ratings?dishes=stew', {
        headers: { 'X-Rater-ID': 'rater-menu' }
      }),
      env
    );
    expect((await bodyOf(read)).ratings.stew).toMatchObject({ count: 1, average: 4, myRating: 4 });
  });
});
