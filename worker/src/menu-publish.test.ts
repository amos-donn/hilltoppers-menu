/**
 * The Worker's own menu build: the parser follows scripts/fetch-menu.mjs, the
 * merge keeps the public all-days file's contract, and the public file is
 * served from KV without touching D1.
 */
import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import worker from './index';
import {
  KV_MENU_ALL,
  KV_MENU_BUILD,
  PAGES_MENU_ALL_URL,
  SOURCE_MENU_URL,
  handleMenuFile,
  menuFileFromState,
  parseBaseMeta,
  parseMealPage,
  publishMenu,
} from './menu-source';
import { payloadFromFile } from './sync';

const fixture = (name: string) => {
  const file = readFileSync(new URL(`../../scripts/test/fixtures/${name}`, import.meta.url).pathname);
  return new TextDecoder().decode(gunzipSync(file));
};

const basePage = fixture('base-page.html.gz');
const mealPage = fixture('meal-page.html.gz');
const breakfastPage = fixture('breakfast-page.html.gz');

const NO_D1 = new Proxy({} as D1Database, {
  get() {
    throw new Error('the menu file must not read D1');
  },
});

function memoryKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const kv = {
    async get(key: string, type?: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
  return { kv: kv as unknown as KVNamespace, store };
}

const json = (data: unknown) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('the source parser', () => {
  test('reads the date, location and meal identifiers from the base page', () => {
    const meta = parseBaseMeta(basePage);
    expect(meta.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(meta.locationGuid.length).toBeGreaterThan(0);
    expect(Object.keys(meta.mealIds).sort()).toEqual(['breakfast', 'dinner', 'lunch']);
    for (const id of Object.values(meta.mealIds)) expect(id.length).toBeGreaterThan(0);
  });

  test('reads both serving lines and the morning station names', () => {
    const lunch = parseMealPage(mealPage);
    expect(lunch.globalFare.length).toBeGreaterThan(0);
    expect(lunch.classicKitchen.length).toBeGreaterThan(0);
    const lunchIds = new Set(lunch.globalFare.map((dish) => dish.id));
    for (const dish of lunch.classicKitchen) expect(lunchIds.has(dish.id)).toBe(false);

    const breakfast = parseMealPage(breakfastPage);
    expect(breakfast.globalFare.length).toBeGreaterThan(0);
    expect(breakfast.classicKitchen.length).toBeGreaterThan(0);
  });

  test('reads a dish with its nutrition, labels, ingredients, portion and id', () => {
    const page = parseMealPage(mealPage);
    const dish = [...page.details.values()].find((entry) => entry.name === 'Meatball Sub');
    expect(dish).toBeTruthy();
    expect(dish!.id).toBe('db65b6f1-d847-4762-80ff-acbc05e77784');
    expect(dish!.section).toBe('Classic Kitchen');
    expect(dish!.portion).toBe('Each per portion');
    expect(dish!.nutrients).toHaveLength(14);
    expect(dish!.nutrients[0]).toEqual(['Calories', '510 cal', '26%']);
    expect(dish!.nutrients.find((row) => row[0] === 'Protein')).toEqual(['Protein', '20 g', '1%']);
    expect(dish!.nutrients.find((row) => row[0] === 'Sodium')).toEqual([
      'Sodium',
      '1,100 mg',
      '48%',
    ]);

    const labels = dish!.labels.map((label) => label[1]);
    for (const expected of ['Eggs', 'Milk', 'Soy', 'Wheat', 'Gluten']) {
      expect(labels).toContain(expected);
    }
    expect(dish!.labels.every((label) => label[0].length > 0)).toBe(true);
    expect(dish!.ingredients).toHaveLength(3);
    expect(dish!.ingredients[0]).toMatch(/^Marinara Sauce Canned \(/);
  });

  test('every served dish keeps its nutrition table and section', () => {
    const page = parseMealPage(mealPage);
    expect(page.recipes.length).toBeGreaterThan(0);
    expect(page.recipes.filter((dish) => dish.nutrients.length === 0)).toEqual([]);
    const sections = new Set(page.recipes.map((dish) => dish.section));
    expect(sections.has('Classic Kitchen')).toBe(true);
    expect(sections.has('Global Fare')).toBe(true);
  });
});

describe('publishing the menu', () => {
  const meta = parseBaseMeta(basePage);

  function sourceFetch(): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.origin + url.pathname !== new URL(SOURCE_MENU_URL).origin + new URL(SOURCE_MENU_URL).pathname) {
        return new Response('not found', { status: 404 });
      }
      const mlguid = url.searchParams.get('mlguid');
      if (!mlguid) return new Response(basePage, { status: 200 });
      if (mlguid === meta.mealIds.breakfast) return new Response(breakfastPage, { status: 200 });
      return new Response(mealPage, { status: 200 });
    }) as unknown as typeof fetch;
  }

  test('writes today into the public all-days file and stamps the build', async () => {
    const { kv, store } = memoryKv();
    const now = Date.parse('2026-12-16T05:30:00Z');
    const seed = {
      updatedAt: '2026-12-15T12:43:09.605Z',
      source: 'menus.tenkites.com',
      menuDates: ['2026-12-15'],
      days: {
        '2026-12-15': {
          breakfast: { classicKitchen: ['Toast'], globalFare: [] },
        },
      },
      dishes: {
        Toast: { name: 'Toast', id: 'toast-id', section: 'Classic Kitchen' },
      },
    };
    const result = await publishMenu(
      { STATUS_KV: kv },
      {
        now,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === PAGES_MENU_ALL_URL) return json(seed);
          return sourceFetch()(input, init);
        }) as unknown as typeof fetch,
      }
    );

    expect(result).toMatchObject({ ok: true, date: meta.date, changed: true });
    const file = JSON.parse(store.get(KV_MENU_ALL)!);
    expect(file.days[meta.date]).toBeTruthy();
    expect(file.menuDates).toContain(meta.date);
    expect(file.menuDates).toContain('2026-12-15');
    expect(file.updatedAt).toBe('2026-12-16T05:30:00.000Z');
    expect(Object.keys(file.days)).toEqual([...Object.keys(file.days)].sort());
    const firstDishName = Object.keys(file.dishes)[0];
    expect(file.dishes[firstDishName].name).toBe(firstDishName);
    expect(JSON.parse(store.get(KV_MENU_BUILD)!)).toMatchObject({
      builtAt: '2026-12-16T05:30:00.000Z',
      date: meta.date,
    });
  });

  test('a run with no new data keeps the data time and still stamps the build', async () => {
    const { kv, store } = memoryKv();
    const first = Date.parse('2026-12-16T05:00:00Z');
    const second = Date.parse('2026-12-16T05:05:00Z');
    await publishMenu({ STATUS_KV: kv }, { now: first, fetch: sourceFetch() });
    const dataTime = JSON.parse(store.get(KV_MENU_ALL)!).updatedAt;

    const again = await publishMenu({ STATUS_KV: kv }, { now: second, fetch: sourceFetch() });
    expect(again).toMatchObject({ ok: true, changed: false });
    expect(JSON.parse(store.get(KV_MENU_ALL)!).updatedAt).toBe(dataTime);
    expect(JSON.parse(store.get(KV_MENU_BUILD)!).builtAt).toBe('2026-12-16T05:05:00.000Z');
  });

  const closedPage = (date: string) => `<!doctype html><html><body>
<script>
k10.settings.menu.guid = '00000000-0000-0000-0000-000000000000';
k10.settings.menu.date = '${date}';
k10.settings.menu.location.guid = 'c93edff8-53e4-46df-bc63-2702d0bbffe5';
</script>
<section data-menu-identifier="00000000-0000-0000-0000-000000000000"></section>
<div class="k10-course__message"><p>We apologize for the inconvenience, but at this time there is no menu currently available</p></div>
</body></html>`;

  test('a closed day at the source is recorded as closed and adds no menu or dish', async () => {
    const { kv, store } = memoryKv({
      [KV_MENU_ALL]: JSON.stringify({
        updatedAt: '2026-12-20T05:00:00.000Z',
        source: 'menus.tenkites.com',
        menuDates: ['2026-12-20'],
        days: { '2026-12-20': { lunch: { classicKitchen: ['Soup'], globalFare: ['Rice'] } } },
        dishes: { Soup: { name: 'Soup', id: 'soup-id' } },
      }),
    });
    const now = Date.parse('2026-12-21T05:02:00Z');
    const call = (async (input: RequestInfo | URL) =>
      new Response(closedPage('2026-12-21'), { status: 200 })) as unknown as typeof fetch;

    const result = await publishMenu({ STATUS_KV: kv }, { now, fetch: call });
    expect(result).toMatchObject({ ok: true, date: '2026-12-21', changed: true, closed: true, days: 0 });
    const file = JSON.parse(store.get(KV_MENU_ALL)!);
    expect(file.closedDays).toEqual(['2026-12-21']);
    expect(file.days['2026-12-21']).toBeUndefined();
    expect(file.menuDates).toEqual(['2026-12-20']);
    expect(Object.keys(file.dishes)).toEqual(['Soup']);
    expect(file.updatedAt).toBe('2026-12-21T05:02:00.000Z');
    expect(JSON.parse(store.get(KV_MENU_BUILD)!).builtAt).toBe('2026-12-21T05:02:00.000Z');

    const again = await publishMenu({ STATUS_KV: kv }, { now: now + 5 * 60_000, fetch: call });
    expect(again).toMatchObject({ ok: true, changed: false, closed: true });
    expect(JSON.parse(store.get(KV_MENU_ALL)!).updatedAt).toBe('2026-12-21T05:02:00.000Z');
    expect(JSON.parse(store.get(KV_MENU_BUILD)!).builtAt).toBe('2026-12-21T05:07:00.000Z');
  });

  test('a real menu for a date clears its closed record', async () => {
    const meta = parseBaseMeta(basePage);
    const { kv, store } = memoryKv({
      [KV_MENU_ALL]: JSON.stringify({
        updatedAt: '2026-12-15T05:00:00.000Z',
        source: 'menus.tenkites.com',
        menuDates: [],
        days: {},
        dishes: {},
        closedDays: [meta.date],
      }),
    });
    const result = await publishMenu(
      { STATUS_KV: kv },
      { now: Date.parse('2026-12-16T05:30:00Z'), fetch: sourceFetch() }
    );
    expect(result).toMatchObject({ ok: true, date: meta.date, closed: false });
    const file = JSON.parse(store.get(KV_MENU_ALL)!);
    expect(file.closedDays).toEqual([]);
    expect(file.days[meta.date]).toBeTruthy();
  });

  test('a failed source read leaves the last good file alone and writes no stamp', async () => {
    const { kv, store } = memoryKv();
    await publishMenu({ STATUS_KV: kv }, { now: Date.parse('2026-12-16T05:00:00Z'), fetch: sourceFetch() });
    const before = store.get(KV_MENU_ALL);
    const stamp = store.get(KV_MENU_BUILD);

    const failed = await publishMenu(
      { STATUS_KV: kv },
      {
        now: Date.parse('2026-12-16T05:05:00Z'),
        fetch: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      }
    );
    expect(failed.ok).toBe(false);
    expect(store.get(KV_MENU_ALL)).toBe(before);
    expect(store.get(KV_MENU_BUILD)).toBe(stamp);
  });
});

describe('the public file routes', () => {
  test('serve the menu and build stamp from KV without touching D1', async () => {
    const { kv } = memoryKv({
      [KV_MENU_ALL]: JSON.stringify({ days: { '2026-12-16': {} } }),
      [KV_MENU_BUILD]: JSON.stringify({ builtAt: '2026-12-16T05:30:00.000Z' }),
    });
    const env = { RATINGS_DB: NO_D1, STATUS_KV: kv };

    const menu = await worker.fetch(new Request('https://example.org/menu-all.json'), env);
    expect(menu.status).toBe(200);
    expect(menu.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await menu.json()).toMatchObject({ days: { '2026-12-16': {} } });

    const stamp = await worker.fetch(new Request('https://example.org/menu-build.json'), env);
    expect(stamp.status).toBe(200);
    expect(await stamp.json()).toMatchObject({ builtAt: '2026-12-16T05:30:00.000Z' });
  });

  test('a missing key is a 404, not an empty file', async () => {
    const { kv } = memoryKv();
    const response = await handleMenuFile(new Request('https://example.org/menu-all.json'), {
      STATUS_KV: kv,
    });
    expect(response?.status).toBe(404);
  });
});

describe('the D1 sync input', () => {
  test('the published state becomes the one-day file, keeping the source dish id', () => {
    const file = menuFileFromState({
      date: '2026-12-16',
      day: { lunch: { classicKitchen: ['Dish A'] } },
      dishes: { 'Dish A': { name: 'Dish A', id: 'id-a' } },
    });
    expect(file).toMatchObject({
      days: { '2026-12-16': { lunch: { classicKitchen: [{ id: 'id-a', name: 'Dish A' }] } } },
    });
    const payload = payloadFromFile(file);
    expect(payload?.days).toEqual([{ date: '2026-12-16', meals: { lunch: { classicKitchen: ['id-a'] } } }]);
    expect(payload?.dishes).toMatchObject([{ id: 'id-a', name: 'Dish A' }]);
  });
});
