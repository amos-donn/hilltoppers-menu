/**
 * The check the owner asked for: every read route answers a normal empty result
 * for an empty day, and a 503 is kept for a real failure only.
 *
 * Run it on its own with `npm run check:empty`; it prints PASS or FAIL per case.
 * The first case starts a database with no tables at all, so it is a genuine
 * first-ever request, not a wiped one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import worker from './index';
import { schoolToday, type VotesEnv } from './votes';

let mf: Miniflare;
let env: VotesEnv;

const DAY = schoolToday();

const ROUTES = ['/api/votes/day', '/api/votes/history', '/api/stats', '/api/leaderboard'];

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(new Request(`https://example.org${path}`, { headers }), env);
}

/** Prints one line per case and lets a failure stop the run with its detail. */
async function runCase(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}`);
    throw error;
  }
}

/** Every route, checked for the status, the JSON type and the CORS header. */
async function allRoutesAnswer() {
  for (const path of ROUTES) {
    const response = await get(path);
    expect(response.status, `${path} status`).toBe(200);
    expect(response.headers.get('Content-Type'), `${path} type`).toContain('application/json');
    expect(response.headers.get('Access-Control-Allow-Origin'), `${path} CORS`).toBe('*');
  }

  const day = (await (await get('/api/votes/day')).json()) as any;
  expect(typeof day.total, 'votes/day total').toBe('number');
  expect(day.split, 'votes/day split').toMatchObject({ classicKitchen: expect.any(Number), globalFare: expect.any(Number) });
  expect(day.shares, 'votes/day shares').toMatchObject({ classicKitchen: expect.any(Number), globalFare: expect.any(Number) });
  expect(day.sideScores, 'votes/day sideScores').toMatchObject({
    classicKitchen: { n: 0, mean: null },
    globalFare: { n: 0, mean: null }
  });

  const history = (await (await get('/api/votes/history')).json()) as any;
  expect(Array.isArray(history.days), 'votes/history days').toBe(true);
  expect(history.prediction, 'votes/history prediction').toMatchObject({ ready: false, daysNeeded: 14 });

  const stats = (await (await get('/api/stats')).json()) as any;
  expect(typeof stats.totalRatings, 'stats totalRatings').toBe('number');
  expect(Array.isArray(stats.stations), 'stats stations').toBe(true);
  expect(Array.isArray(stats.periods), 'stats periods').toBe(true);
  expect(stats.people, 'stats people').toMatchObject({ votes: expect.any(Number), ratings: expect.any(Number) });

  const board = (await (await get('/api/leaderboard')).json()) as any;
  expect(Array.isArray(board.dishes), 'leaderboard dishes').toBe(true);
  expect(board.totals, 'leaderboard totals').toMatchObject({ ratings: expect.any(Number) });
  expect(board.todayLunch === null || typeof board.todayLunch === 'object', 'leaderboard todayLunch').toBe(true);
}

/** Empties every row but leaves the tables, so a case starts from no data. */
async function clearRows() {
  for (const table of [
    'votes',
    'side_scores',
    'dish_ratings',
    'rater_writes',
    'menu_days',
    'dishes',
    'dish_days',
    'snapshot_cache',
    'cache_state'
  ]) {
    await env.RATINGS_DB.prepare(`DELETE FROM ${table}`).run();
  }
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  // No schema is applied here on purpose: case 1 must start with an empty database.
  env = { RATINGS_DB: await mf.getD1Database('RATINGS_DB') } as unknown as VotesEnv;
});

afterAll(async () => {
  await mf.dispose();
});

describe('empty states answer 200', () => {
  test('first-ever request, with no tables at all', async () => {
    await runCase('first-ever request (no tables)', async () => {
      await allRoutesAnswer();
    });
  });

  test('a database with tables but no rows at all', async () => {
    await runCase('no rows at all', async () => {
      await clearRows();
      await allRoutesAnswer();
      const day = (await (await get('/api/votes/day')).json()) as any;
      expect(day.total).toBe(0);
      expect(day.open).toBe(false);
      expect(day.reason).toBe('menu-not-up');
    });
  });

  test('a menu row with no votes', async () => {
    await runCase('a menu row with no votes', async () => {
      await clearRows();
      await env.RATINGS_DB
        .prepare('INSERT INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)')
        .bind(DAY, '{}', Date.now())
        .run();
      await allRoutesAnswer();
      const day = (await (await get('/api/votes/day')).json()) as any;
      expect(day.total).toBe(0);
      expect(day.open).toBe(true);
      expect(day.reason).toBeNull();
    });
  });

  test('votes but no side scores', async () => {
    await runCase('votes but no side scores', async () => {
      await clearRows();
      await env.RATINGS_DB.batch([
        env.RATINGS_DB.prepare('INSERT INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)').bind(DAY, '{}', Date.now()),
        env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
          .bind(DAY, 'person-a', 'classicKitchen', Date.now(), Date.now()),
        env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
          .bind(DAY, 'person-b', 'globalFare', Date.now(), Date.now())
      ]);
      await allRoutesAnswer();
      const day = (await (await get('/api/votes/day')).json()) as any;
      expect(day.total).toBe(2);
      expect(day.split).toEqual({ classicKitchen: 1, globalFare: 1 });
      expect(day.sideScores).toEqual({
        classicKitchen: { n: 0, mean: null },
        globalFare: { n: 0, mean: null }
      });
    });
  });

  test('votes but no dish ratings', async () => {
    await runCase('votes but no dish ratings', async () => {
      await clearRows();
      await env.RATINGS_DB.batch([
        env.RATINGS_DB.prepare('INSERT INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)').bind(DAY, '{}', Date.now()),
        env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
          .bind(DAY, 'person-a', 'classicKitchen', Date.now(), Date.now()),
        env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at, changes) VALUES (?, ?, ?, ?, ?, 0)')
          .bind(DAY, 'person-b', 'globalFare', Date.now(), Date.now())
      ]);
      await allRoutesAnswer();
      const stats = (await (await get('/api/stats')).json()) as any;
      const board = (await (await get('/api/leaderboard')).json()) as any;
      const ratings = (await (await get('/api/ratings?dishes=no-such-dish')).json()) as any;
      expect(stats.totalRatings).toBe(0);
      expect(board.totals.ratings).toBe(0);
      // The reply carries `asOf` now, so the shape is compared loosely.
      expect(ratings).toMatchObject({ ratings: {} });
    });
  });

  test('a real failure still answers 503 with the same message', async () => {
    await runCase('a missing binding stays a 503', async () => {
      const broken = {} as VotesEnv;
      const response = await worker.fetch(new Request('https://example.org/api/stats'), broken);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Ratings are unavailable. Please try again.' });
    });
  });
});
