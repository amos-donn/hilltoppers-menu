/**
 * The check that stops the read cost from creeping back.
 *
 * The outage this guards against: two page-shaped routes aggregated
 * `dish_ratings` on every request, each page view read about 9,000 rows, and a
 * single day of page views reached the free plan's five-million-row limit at
 * 5.08M. Rows read is what the plan counts.
 *
 * So the assertion is on the shape of the work, not on a timing: for every read
 * route, count the prepared statements it runs and refuse any statement that
 * touches `dish_ratings` without a narrow filter (one dish, one person, or a
 * LIMIT). A full scan fails this test, whatever its price looks like.
 *
 * Run it with `npx vitest run src/read-cost.test.ts`. It prints one line per
 * route with the statements it ran.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import worker from './index';
import type { RatingsEnv } from './ratings';
import { refreshSnapshots } from './snapshots';
import { schoolToday } from './shared';

let mf: Miniflare;
let db: D1Database;
let kv: KVNamespace;
let env: RatingsEnv;

/** Every statement the route ran, in order, since the last reset. */
let recorded: string[] = [];

/**
 * A D1 handle that records the SQL a route prepares. `batch` is recorded as one
 * note: the statements inside it were prepared one by one and are already here.
 */
function recorder(target: D1Database): D1Database {
  return new Proxy(target, {
    get(source, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          recorded.push(String(sql));
          return source.prepare(sql);
        };
      }
      if (property === 'batch') {
        return (statements: D1PreparedStatement[]) => {
          recorded.push(`BATCH of ${statements.length}`);
          return source.batch(statements);
        };
      }
      const value = Reflect.get(source, property, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  }) as D1Database;
}

/**
 * A D1 handle that counts the rows each statement returned. A row read is what
 * the free plan charges, so this is the number the guard adds up. Writes go
 * through `run`, which returns one meta row and is not counted.
 */
function rowsDb(target: D1Database, counter: { rows: number }): D1Database {
  return new Proxy(target, {
    get(source, property) {
      if (property === 'prepare') {
        // `bind` must hand back a wrapped statement too, or the chain loses the
        // counter at the first parameterised query.
        const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
          new Proxy(statement, {
            get(inner, name) {
              if (name === 'first') {
                return async (...args: unknown[]) => {
                  const row = await (inner.first as (...a: unknown[]) => Promise<unknown>)(...args);
                  counter.rows += row ? 1 : 0;
                  return row;
                };
              }
              if (name === 'all') {
                return async (...args: unknown[]) => {
                  const result = (await (inner.all as (...a: unknown[]) => Promise<{ results?: unknown[] }>)(
                    ...args
                  )) as { results?: unknown[] };
                  counter.rows += result.results?.length ?? 0;
                  return result;
                };
              }
              if (name === 'bind') {
                return (...args: unknown[]) =>
                  wrap((inner.bind as (...a: unknown[]) => D1PreparedStatement)(...args));
              }
              const value = Reflect.get(inner, name, inner);
              return typeof value === 'function' ? value.bind(inner) : value;
            }
          });
        return (sql: string) => wrap(source.prepare(sql));
      }
      const value = Reflect.get(source, property, source);
      return typeof value === 'function' ? value.bind(source) : value;
    }
  }) as D1Database;
}

const HEADERS = { 'Content-Type': 'application/json', 'X-Person-ID': 'rater-a' };

function get(path: string): Promise<Response> {
  return worker.fetch(new Request(`https://example.org${path}`, { headers: HEADERS }), env);
}

function post(path: string, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`https://example.org${path}`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(body)
    }),
    env
  );
}

/** The statements a route runs once every cache row it needs exists. */
async function measure(path: string): Promise<string[]> {
  recorded = [];
  const response = await get(path);
  expect(response.status, `${path} status`).toBe(200);
  await response.text();
  return recorded.filter((sql) => !sql.startsWith('BATCH'));
}

/**
 * A statement that reads `dish_ratings` must be bounded: one dish, one person,
 * or a LIMIT. Anything else is a scan and is what this test exists to refuse.
 */
function narrow(sql: string): boolean {
  // Only reads can scan: a write names the row it touches.
  if (!/^\s*select/i.test(sql)) return true;
  if (!/dish_ratings/i.test(sql)) return true;
  const text = sql.replace(/\s+/g, ' ');
  return (
    /limit\s+\?|limit\s+\d+/i.test(text) ||
    /dish_id\s*=\s*\?/i.test(text) ||
    /dish_id\s+in\s*\(/i.test(text) ||
    /person\s*=\s*\?/i.test(text)
  );
}

const LIMITS: Record<string, number> = {
  '/api/ratings?dishes=salmon,poutine': 3,
  // The menu page's stars: the same one cached row, all-time instead of one day.
  '/api/ratings?dishes=salmon,poutine&scope=all': 3,
  '/api/stats': 1,
  '/api/dishes?scope=all': 1,
  '/api/dishes?scope=today': 1,
  '/api/ratings/daily': 1,
  '/api/ratings/history?dish=salmon': 4,
  '/api/ratings/history?station=Global%20Fare': 1,
  '/api/ratings/history?period=lunch': 1,
  '/api/leaderboard': 1
};

/**
 * What a page reads before anyone has asked for history: today's ratings on the
 * menu page, today's vote and side score on the poll page. None of these may
 * read across all days.
 */
const FIRST_LOAD = [
  '/api/ratings?dishes=salmon,poutine',
  '/api/dishes?scope=today',
  '/api/stats',
  '/api/votes/day',
  '/api/side-scores/day'
];

/** The deliberate asks: history, one call each, from the cache. */
const HISTORY = [
  '/api/ratings?scope=all&dishes=salmon,poutine',
  '/api/dishes?scope=all',
  '/api/leaderboard',
  '/api/ratings/daily'
];

/**
 * A first-load statement must be bounded by a day, a narrow filter, a LIMIT, or
 * a cache row. Anything else reads across all days and fails.
 */
function dayBounded(sql: string): boolean {
  if (/snapshot_cache|leaderboard_cache/i.test(sql)) return true;
  const text = sql.replace(/\s+/g, ' ');
  return (
    /\bday\s*=\s*\?|\bdate\s*=\s*\?/i.test(text) ||
    /updated_at\s*[<>]=?\s*\?/i.test(text) ||
    /dish_id\s*=\s*\?|person\s*=\s*\?/i.test(text) ||
    /limit\s+\?|limit\s+\d+/i.test(text)
  );
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB'],
    kvNamespaces: ['STATUS_KV']
  });
  db = await mf.getD1Database('RATINGS_DB');
  kv = (await mf.getKVNamespace('STATUS_KV')) as unknown as KVNamespace;
  env = { RATINGS_DB: recorder(db), STATUS_KV: kv } as unknown as RatingsEnv;

  for (const statement of readFileSync('schema.sql', 'utf8').split(';').filter((part) => part.trim())) {
    await db.prepare(statement).run();
  }

  // A small, realistic day: two sides, three meals, a few raters. It is the
  // school's day, because that is the day the poll opens on.
  const day = schoolToday();
  // The poll only opens once the day's menu is in D1, the same signal the
  // widget uses, so the vote measurement below needs it.
  await db
    .prepare('INSERT OR REPLACE INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)')
    .bind(day, '{}', Date.now())
    .run();
  await post('/api/dishes/catalog', {
    date: day,
    dishes: [],
    stations: {
      'Global Fare': ['Salmon', 'Poutine'],
      'Classic Kitchen': ['Meatloaf'],
      Greens: ['Salad']
    },
    periods: { breakfast: ['Salad'], lunch: ['Poutine', 'Meatloaf'], dinner: ['Salmon'] }
  });
  for (const [dish, rating, rater] of [
    ['Salmon', 5, 'rater-a'],
    ['Salmon', 4, 'rater-b'],
    ['Poutine', 3, 'rater-a'],
    ['Meatloaf', 2, 'rater-b'],
    ['Salad', 4, 'rater-c']
  ] as [string, number, string][]) {
    const response = await worker.fetch(
      new Request('https://example.org/api/ratings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Person-ID': rater },
        body: JSON.stringify({ dish, rating })
      }),
      env
    );
    expect(response.status).toBe(200);
  }

  // A season of history at the size the outage met: 120 voters a day for 300
  // days. Before the guard, one poll page load read all of it twice over.
  const people = Array.from({ length: 120 }, (_, index) => `voter-${index}`);
  const history: D1PreparedStatement[] = [];
  const origin = Date.parse(`${day}T00:00:00Z`);
  for (let back = 1; back <= 300; back++) {
    const past = new Date(origin - back * 86_400_000).toISOString().slice(0, 10);
    for (let at = 0; at < people.length; at += 15) {
      // D1 caps a statement at 100 bound parameters, and this one binds five.
      const chunk = people.slice(at, at + 15);
      history.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO votes (day, person, side, created_at, updated_at, changes)
             VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, 0)').join(', ')}`
          )
          .bind(
            ...chunk.flatMap((person, index) => [
              past,
              person,
              index % 2 ? 'globalFare' : 'classicKitchen',
              origin,
              origin
            ])
          )
      );
    }
  }
  for (let at = 0; at < history.length; at += 40) {
    await db.batch(history.slice(at, at + 40));
  }
  await db.prepare('INSERT OR IGNORE INTO voters (person) SELECT person FROM votes').run();

  // The cron's rebuild, then a warm pass so every cold key exists before the
  // measurement: a page view in normal use finds the row already there.
  await refreshSnapshots(env, { force: true });
  for (const path of [...Object.keys(LIMITS), ...FIRST_LOAD, ...HISTORY]) {
    const response = await get(path);
    expect(response.status, `${path} warms`).toBe(200);
    await response.text();
  }
  // Thirty-six thousand seeded vote rows take longer than the default hook
  // limit allows.
}, 120_000);

afterAll(async () => {
  await mf.dispose();
});

describe('read routes cost a row, not a scan', () => {
  test('each read route runs a small number of statements and none of them scans', async () => {
    const lines: string[] = [];
    for (const [path, limit] of Object.entries(LIMITS)) {
      const statements = await measure(path);
      lines.push(`${path.padEnd(44)} ${String(statements.length).padStart(2)} statement(s)`);
      for (const sql of statements) {
        lines.push(`    ${sql.replace(/\s+/g, ' ').slice(0, 110)}`);
      }
      expect(statements.length, `${path} ran ${statements.length} statements`).toBeLessThanOrEqual(limit);
      for (const sql of statements) {
        expect(narrow(sql), `${path} scans: ${sql.replace(/\s+/g, ' ').slice(0, 140)}`).toBe(true);
      }
    }
    console.log(lines.join('\n'));
  });

  test('the statistics route reads one cached row and nothing else', async () => {
    const statements = await measure('/api/stats');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('snapshot_cache');
  });

  test('the dish list reads one cached row and nothing else', async () => {
    const statements = await measure('/api/dishes?scope=all');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('snapshot_cache');
    expect(statements.some((sql) => /from dish_ratings/i.test(sql))).toBe(false);
  });

  test('the per-dish averages are one row, plus the caller own rating', async () => {
    const statements = await measure('/api/ratings?dishes=salmon,poutine');
    expect(statements.filter((sql) => /dish_ratings/i.test(sql))).toHaveLength(1);
    expect(statements.find((sql) => /dish_ratings/i.test(sql))).toContain('person = ?');
  });

  test('the volume histogram reads one cached row', async () => {
    const statements = await measure('/api/ratings/daily');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('snapshot_cache');
  });

  test('a station timeline is one cached row, not a grouped scan', async () => {
    const statements = await measure('/api/ratings/history?station=Global%20Fare');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('snapshot_cache');
  });

  test('the strength table is one cached row and never a ratings count', async () => {
    const statements = await measure('/api/leaderboard');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('leaderboard_cache');
    expect(statements.some((sql) => /count\(\*\)/i.test(sql))).toBe(false);
  });

  test('a write stamps one row and rebuilds nothing', async () => {
    recorded = [];
    const response = await post('/api/ratings', { dish: 'Salmon', rating: 5 });
    expect(response.status).toBe(200);
    // The write itself, the cap row, the dirty stamp, and the dish's own
    // aggregate — no full-table read and no page rebuild.
    const statements = recorded.filter((sql) => !sql.startsWith('BATCH'));
    for (const sql of statements) {
      expect(narrow(sql), `write scans: ${sql.replace(/\s+/g, ' ').slice(0, 140)}`).toBe(true);
    }
    expect(statements.some((sql) => /insert into cache_state/i.test(sql))).toBe(true);
  });

  test('a first page load runs no statement without a day bound or a cache row', async () => {
    const lines: string[] = [];
    for (const path of FIRST_LOAD) {
      const statements = await measure(path);
      lines.push(`${path.padEnd(44)} ${String(statements.length).padStart(2)} statement(s)`);
      for (const sql of statements) {
        const flat = sql.replace(/\s+/g, ' ').slice(0, 110);
        lines.push(`    ${flat}`);
        expect(dayBounded(sql), `${path} reads across days: ${flat}`).toBe(true);
      }
    }
    console.log(lines.join('\n'));
  });

  test('a history view is a small fixed number of statements, and only reads the cache', async () => {
    const lines: string[] = [];
    for (const path of HISTORY) {
      const statements = await measure(path);
      lines.push(`${path.padEnd(44)} ${String(statements.length).padStart(2)} statement(s)`);
      expect(statements.length, `${path} ran ${statements.length} statements`).toBeLessThanOrEqual(2);
      for (const sql of statements) {
        const flat = sql.replace(/\s+/g, ' ').slice(0, 110);
        lines.push(`    ${flat}`);
        if (/from dish_ratings/i.test(sql)) {
          expect(narrow(sql), `${path} scans: ${flat}`).toBe(true);
        }
      }
    }
    console.log(lines.join('\n'));
  });

  test('the cron rebuild is the only place that reads the whole ratings table', async () => {
    recorded = [];
    await refreshSnapshots(env, { force: true });
    const reads = recorded.filter((sql) => /from dish_ratings/i.test(sql));
    expect(reads.length).toBeGreaterThan(0);
    // One pass over the ratings, not one per page. The read is bounded too.
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/limit/i);
    // A rebuild writes a handful of bundles, not one row per filter, so it fits
    // one invocation's statement budget on the free plan.
    console.log(`rebuild statements: ${recorded.length}`);
    expect(recorded.length).toBeLessThanOrEqual(40);
  });

  test('what one page load and one vote cost now', async () => {
    const counted = { rows: 0 };
    const pageEnv = { RATINGS_DB: rowsDb(db, counted), STATUS_KV: kv } as unknown as RatingsEnv;
    const call = async (path: string) => {
      counted.rows = 0;
      const response = await worker.fetch(
        new Request(`https://example.org${path}`, { headers: HEADERS }),
        pageEnv
      );
      expect(response.status, path).toBe(200);
      await response.text();
      return counted.rows;
    };

    // The menu page: today's per-dish counts, today's dish list, the stats.
    const menu = await call('/api/ratings?dishes=salmon,poutine');
    const dishes = await call('/api/dishes?scope=today');
    const stats = await call('/api/stats');

    // The poll page: the day's split, and the same per-dish counts.
    const poll = await call('/api/votes/day');
    const pollRatings = await call('/api/ratings?dishes=salmon,poutine');

    // One vote.
    counted.rows = 0;
    const voted = await worker.fetch(
      new Request('https://example.org/api/votes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Person-ID': 'rater-a' },
        body: JSON.stringify({ side: 'classicKitchen' })
      }),
      pageEnv
    );
    expect(voted.status).toBe(200);
    await voted.text();
    const vote = counted.rows;

    const leaderboard = await call('/api/leaderboard');
    const menuLoad = menu + dishes + stats;
    const pollLoad = poll + pollRatings;
    console.log(
      [
        `menu page load        ${String(menuLoad).padStart(4)} rows`,
        `  /api/ratings        ${String(menu).padStart(4)}`,
        `  /api/dishes         ${String(dishes).padStart(4)}`,
        `  /api/stats          ${String(stats).padStart(4)}`,
        `poll page load        ${String(pollLoad).padStart(4)} rows`,
        `  /api/votes/day      ${String(poll).padStart(4)}`,
        `one vote              ${String(vote).padStart(4)} rows`,
        `one leaderboard view  ${String(leaderboard).padStart(4)} rows`
      ].join('\n')
    );

    // The numbers in docs/d1-reads.md. A regression that scans a table shows up
    // here as a jump, because a scan returns far more rows than the page holds.
    expect(menuLoad).toBeLessThan(200);
    expect(pollLoad).toBeLessThan(1_000);
    expect(vote).toBeLessThan(1_000);
    expect(leaderboard).toBeLessThan(5);
  });

  test("the day's split and the closed-day tally do not read every vote", async () => {
    // The two reads that emptied the allowance: a 90-day group for the
    // prediction, and one group over every vote ever cast for the person's
    // "called" line. Both are bounded now.
    const statements = await measure('/api/votes/day');
    for (const sql of statements) {
      const flat = sql.replace(/\s+/g, ' ');
      if (/from votes/i.test(flat) && !/from voters/i.test(flat)) {
        // A day bound or the caller's own rows: both are narrow, and the
        // person query carries its own LIMIT.
        const bounded = /\bday\s*=\s*\?/i.test(flat) || /person\s*=\s*\?/i.test(flat);
        expect(bounded, `reads across days: ${flat.slice(0, 140)}`).toBe(true);
      }
    }
  });

  test('a cron tick with nothing to rebuild costs one row', async () => {
    recorded = [];
    const result = await refreshSnapshots(env);
    expect(result.rebuilt).toBe(false);
    // The dirty flag and nothing else: a quiet day costs the plan nothing.
    console.log(`idle tick statements: ${recorded.length}`);
    expect(recorded.length).toBeLessThanOrEqual(2);
  });
});
