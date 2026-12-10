/**
 * The day's read guard.
 *
 * The outage this prevents: the free plan allows five million rows read a day,
 * the allowance ran out at about 12:05 UTC on 9 December 2026, and every
 * ratings route answered 503 until midnight. These tests pin the three things
 * that must hold now:
 *
 *   - Under the guard, a read route reads the database as before.
 *   - At the guard, a read route answers from KV and touches no database at all.
 *   - Above the guard, a vote still writes. The guard is a read limit, not a
 *     freeze.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import worker from './index';
import { refreshSnapshots } from './snapshots';
import {
  BATCH_MS,
  BATCH_ROWS,
  DAILY_LIMIT,
  GUARD_ROWS,
  budgetKey,
  readBudget,
  readEarlier,
  resetBudget,
  resetBudgetCache,
  spend,
  utcDay,
  type BudgetEnv
} from './budget';
import type { Env } from './dispatch';
import { schoolToday } from './shared';

let mf: Miniflare;
let db: D1Database;
let kv: KVNamespace;

/** The counter's day: Cloudflare resets the allowance at 00:00 UTC. */
const DAY = utcDay();
/** The day the pages read: the school's day, which is not the UTC day. */
const SCHOOL = schoolToday();

/** A database that fails the test if anything reads it. */
const NO_D1 = new Proxy({} as D1Database, {
  get() {
    throw new Error('the guard must not read D1');
  }
});

const withDb = (): Env => ({ RATINGS_DB: db, STATUS_KV: kv }) as unknown as Env;
const withoutDb = (): Env => ({ RATINGS_DB: NO_D1, STATUS_KV: kv }) as unknown as Env;

const get = (path: string) => new Request(`https://example.org${path}`);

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

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB'],
    kvNamespaces: ['STATUS_KV']
  });
  db = await mf.getD1Database('RATINGS_DB');
  kv = (await mf.getKVNamespace('STATUS_KV')) as unknown as KVNamespace;

  for (const statement of readFileSync('schema.sql', 'utf8').split(';').filter((part) => part.trim())) {
    await db.prepare(statement).run();
  }

  // A day with a menu, two votes and a rating, then the cron's rebuild: the
  // same path a real day takes, and it leaves the KV bundle the guard serves.
  await db
    .prepare('INSERT OR REPLACE INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)')
    .bind(SCHOOL, '{}', Date.now())
    .run();
  await db
    .prepare('INSERT OR REPLACE INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
    .bind(SCHOOL, 'rater-a', 'classicKitchen', Date.now(), Date.now())
    .run();
  await db
    .prepare('INSERT OR REPLACE INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
    .bind(SCHOOL, 'rater-b', 'globalFare', Date.now(), Date.now())
    .run();
  await db
    .prepare('INSERT OR REPLACE INTO dish_ratings (dish_id, person, rating, updated_at) VALUES (?, ?, ?, ?)')
    .bind('salmon', 'rater-a', 5, Date.now())
    .run();

  await refreshSnapshots(withDb(), { force: true });
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  await kv.delete(budgetKey(DAY));
  resetBudgetCache();
});

describe("the day's counter", () => {
  test('starts at zero and does not trip', async () => {
    const budget = await readBudget({ STATUS_KV: kv } as BudgetEnv);
    expect(budget.rows).toBe(0);
    expect(budget.tripped).toBe(false);
  });

  test('adds what a route read, and writes it to KV', async () => {
    // The first spend in an isolate flushes at once, so the test does not wait
    // for the half-hour batch window.
    await spend({ STATUS_KV: kv } as BudgetEnv, 305);
    const stored = Number(await kv.get(budgetKey(DAY)));
    expect(stored).toBe(305);
    const budget = await readBudget({ STATUS_KV: kv } as BudgetEnv);
    expect(budget.rows).toBe(305);
  });

  test('trips at 80% of the five million rows', async () => {
    expect(GUARD_ROWS).toBe(4_000_000);
    await kv.put(budgetKey(DAY), String(GUARD_ROWS - 1));
    expect((await readBudget({ STATUS_KV: kv } as BudgetEnv)).tripped).toBe(false);
    await kv.put(budgetKey(DAY), String(GUARD_ROWS));
    // The answer is kept for a minute, so a test that changes KV says so.
    resetBudgetCache();
    expect((await readBudget({ STATUS_KV: kv } as BudgetEnv)).tripped).toBe(true);
  });

  test('one KV read serves a minute of requests, and then asks again', async () => {
    const at = Date.parse(`${DAY}T12:00:00Z`);
    await kv.put(budgetKey(DAY), '1000');
    resetBudgetCache();

    const counter = { gets: 0 };
    const watched = countingKv(kv, counter);
    for (let request = 0; request < 5; request++) {
      const budget = await readBudget({ STATUS_KV: watched } as BudgetEnv, at + request * 1000);
      expect(budget.rows).toBe(1000);
      expect(budget.tripped).toBe(false);
    }
    expect(counter.gets).toBe(1);

    // Past the minute it asks KV again, so a count written elsewhere is seen.
    await kv.put(budgetKey(DAY), '2000');
    const later = await readBudget({ STATUS_KV: watched } as BudgetEnv, at + 61_000);
    expect(later.rows).toBe(2000);
    expect(counter.gets).toBe(2);
  });

  test('the counter is written about twice an hour, not twelve times', () => {
    // The free plan allows 1,000 KV writes a day and the account was at 509 by
    // 15:48 UTC on 10 December: a flush every five minutes was about 288 of them.
    expect(BATCH_MS).toBe(30 * 60 * 1000);
    expect(BATCH_ROWS).toBe(50_000);
    expect((24 * 60) / (BATCH_MS / 60_000)).toBe(48);

    // What the lag can cost: the guard trips at 4,000,000 counted rows and D1
    // allows 5,000,000, so a batch of rows not yet written still cannot put the
    // day past the limit.
    expect(DAILY_LIMIT - GUARD_ROWS).toBeGreaterThanOrEqual(19 * BATCH_ROWS);
  });

  test('rows inside the half-hour window wait, and an explicit flush writes them', async () => {
    resetBudgetCache();
    await spend({ STATUS_KV: kv } as BudgetEnv, 400);
    expect(Number(await kv.get(budgetKey(DAY)))).toBe(400);

    // Inside the window, and well under 50,000 rows: no second write.
    await spend({ STATUS_KV: kv } as BudgetEnv, 1000);
    expect(Number(await kv.get(budgetKey(DAY)))).toBe(400);

    // The queued rows are still in the answer, so the guard is never behind
    // what this isolate has charged.
    expect((await readBudget({ STATUS_KV: kv } as BudgetEnv)).rows).toBe(1400);

    // A caller that needs the number now still gets it written: the queued rows
    // go with the new ones, and none is counted twice.
    await spend({ STATUS_KV: kv } as BudgetEnv, 1000, { flush: true });
    expect(Number(await kv.get(budgetKey(DAY)))).toBe(2400);
    expect((await readBudget({ STATUS_KV: kv } as BudgetEnv)).rows).toBe(2400);
  });

  test('a spend moves the remembered count forward, never back', async () => {
    await kv.put(budgetKey(DAY), '1000');
    resetBudgetCache();
    expect((await readBudget({ STATUS_KV: kv } as BudgetEnv)).rows).toBe(1000);

    await spend({ STATUS_KV: kv } as BudgetEnv, 5000, { flush: true });
    const after = await readBudget({ STATUS_KV: kv } as BudgetEnv);
    expect(after.rows).toBe(6000);
    // The same number KV holds, so the kept answer can never hide a bigger one.
    expect(Number(await kv.get(budgetKey(DAY)))).toBe(6000);
  });

  test('resets at midnight, and only once', async () => {
    await kv.put(budgetKey(DAY), String(1234));
    const kept = await resetBudget({ STATUS_KV: kv } as BudgetEnv);
    expect(kept).toEqual({ day: DAY, started: false });
    expect(Number(await kv.get(budgetKey(DAY)))).toBe(1234);

    // A new UTC day has no key, so the first tick of that day starts it at zero.
    const tomorrow = Date.parse(`${DAY}T00:00:00Z`) + 86_400_000;
    const started = await resetBudget({ STATUS_KV: kv } as BudgetEnv, tomorrow);
    expect(started?.started).toBe(true);
    expect(await kv.get(budgetKey(utcDay(tomorrow)))).toBe('0');
  });

  test('a deploy without KV keeps working, and never trips', async () => {
    await spend({} as BudgetEnv, 1000);
    expect((await readBudget({} as BudgetEnv)).tripped).toBe(false);
  });
});

describe('a normal day reads the database', () => {
  test('a page number comes from D1 under the guard', async () => {
    const response = await worker.fetch(get(`/api/stats?date=${SCHOOL}&offset=240`), withDb());
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.showingEarlier).toBeUndefined();
    expect(body.totalRatings).toBe(1);
  });

  test('the request is charged to the day', async () => {
    await worker.fetch(get(`/api/stats?date=${SCHOOL}&offset=240`), withDb());
    // The spend writes on the first call of a fresh isolate.
    expect(Number(await kv.get(budgetKey(DAY)))).toBeGreaterThan(0);
  });
});

describe('at the guard the reads come from KV', () => {
  beforeEach(async () => {
    await kv.put(budgetKey(DAY), String(GUARD_ROWS));
  });

  test('a page number answers with the earlier data and reads no D1 row', async () => {
    const response = await worker.fetch(get(`/api/stats?date=${SCHOOL}&offset=240`), withoutDb());
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.showingEarlier).toBe(true);
    expect(body.earlierAsOf).toBeTruthy();
    expect(body.earlierReason).toContain('4,000,000');
    expect(typeof body.totalRatings).toBe('number');
  });

  test('the dish list, the per-dish counts and the volume graph answer too', async () => {
    for (const path of [
      `/api/dishes?scope=today&date=${SCHOOL}&offset=240`,
      `/api/ratings?dishes=salmon&scope=all`,
      `/api/ratings/daily?date=${SCHOOL}&offset=240`
    ]) {
      const response = await worker.fetch(get(path), withoutDb());
      expect(response.status, path).toBe(200);
      const body = (await response.json()) as any;
      expect(body.showingEarlier, path).toBe(true);
    }
  });

  test('the poll split comes from KV, and the poll stays open', async () => {
    const response = await worker.fetch(get(`/api/votes/day?date=${SCHOOL}`), withoutDb());
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.showingEarlier).toBe(true);
    // Two votes: one each side.
    expect(body.split).toEqual({ classicKitchen: 1, globalFare: 1 });
    // A vote is a write, and the guard is a read limit: the poll must stay open.
    expect(body.open).toBe(true);
  });

  test('the person line is left blank rather than guessed', async () => {
    const body = (await (
      await worker.fetch(get('/api/votes/day'), withoutDb())
    ).json()) as any;
    expect(body.mine).toBeNull();
    expect(body.stats).toBeNull();
  });

  test('a vote still writes while the guard is up', async () => {
    const response = await worker.fetch(
      new Request('https://example.org/api/votes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Person-ID': 'rater-c' },
        body: JSON.stringify({ side: 'globalFare' })
      }),
      withDb()
    );
    expect(response.status).toBe(200);
    const row = await db
      .prepare('SELECT side FROM votes WHERE person = ?')
      .bind('rater-c')
      .first<{ side: string }>();
    expect(row?.side).toBe('globalFare');
  });

  test('a rating still writes while the guard is up', async () => {
    const response = await worker.fetch(
      new Request('https://example.org/api/ratings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Person-ID': 'rater-d' },
        body: JSON.stringify({ dish: 'Poutine', rating: 4 })
      }),
      withDb()
    );
    expect(response.status).toBe(200);
    const row = await db
      .prepare('SELECT rating FROM dish_ratings WHERE person = ?')
      .bind('rater-d')
      .first<{ rating: number }>();
    expect(Number(row?.rating)).toBe(4);
  });

  test('a menu route is not answered with page data it does not have', async () => {
    // The guard never invents an answer for a route outside the bundle: the
    // menu routes keep their own path.
    const response = await worker.fetch(get(`/api/menu/day?date=${SCHOOL}`), withoutDb());
    expect(response.status).toBe(503);
  });

  test('the bundle is written by the cron, not by a request', async () => {
    const bundle = await readEarlier({ STATUS_KV: kv } as BudgetEnv);
    expect(bundle).not.toBeNull();
    expect(Object.keys(bundle?.stats ?? {})).toContain('240');
    expect(bundle?.votes?.date).toBeTruthy();
    expect(Object.keys(bundle?.votes?.outcomes ?? {}).length).toBeGreaterThan(0);
  });
});
