import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import worker from './index';
import { fitBradleyTerry, type BtPair } from './bt';
import { MIN_COMPARISONS, type LeaderboardEnv } from './leaderboard';

let mf: Miniflare;
let env: LeaderboardEnv;

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();

/** A chain of wins: `winner` beats `loser` once per repetition. */
function beats(winner: string, loser: string, times: number, weight = 1): BtPair[] {
  return Array.from({ length: times }, () => ({ a: winner, b: loser, weight }));
}

const strengths = (result: ReturnType<typeof fitBradleyTerry>) =>
  Object.fromEntries(Object.entries(result.dishes).map(([id, dish]) => [id, dish.strength]));

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  env = { RATINGS_DB: await mf.getD1Database('RATINGS_DB') } as unknown as LeaderboardEnv;
  for (const statement of readFileSync('schema.sql', 'utf8').split(';').filter((part) => part.trim())) {
    await env.RATINGS_DB.prepare(statement).run();
  }
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  await env.RATINGS_DB.batch([
    env.RATINGS_DB.prepare('DELETE FROM dish_ratings'),
    env.RATINGS_DB.prepare('DELETE FROM dishes'),
    env.RATINGS_DB.prepare('DELETE FROM dish_days'),
    env.RATINGS_DB.prepare('DELETE FROM dish_periods'),
    env.RATINGS_DB.prepare('DELETE FROM leaderboard_cache')
  ]);
});

/** Seeds a catalogue row and a rating, keeping the tables consistent. */
async function rate(dish: string, rater: string, rating: number, at: number, period = 'lunch', day = '2026-12-08') {
  await env.RATINGS_DB.batch([
    env.RATINGS_DB.prepare(
      'INSERT INTO dishes (id, name, first_seen, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
    ).bind(dish, dish.replace(/\b\w/g, (c) => c.toUpperCase()), day, day),
    env.RATINGS_DB.prepare(
      'INSERT INTO dish_periods (dish_id, period, day) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'
    ).bind(dish, period, day),
    env.RATINGS_DB.prepare(
      `INSERT INTO dish_ratings (dish_id, rater_id, rating, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (dish_id, rater_id) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at`
    ).bind(dish, rater, rating, at)
  ]);
}

const leaderboard = async (query = 'date=2026-12-08&offset=300') => {
  const response = await worker.fetch(new Request(`https://example.org/api/leaderboard?${query}`), env);
  return { status: response.status, body: (await response.json()) as any };
};

describe('the fit', () => {
  test('puts a dish that wins every comparison on top', () => {
    const result = fitBradleyTerry(['a', 'b', 'c'], [
      ...beats('a', 'b', 12),
      ...beats('b', 'c', 12),
      ...beats('a', 'c', 12)
    ]);
    const s = strengths(result);
    expect(s.a).toBeGreaterThan(s.b);
    expect(s.b).toBeGreaterThan(s.c);
    // Three wins of twelve should be a strong favourite, not a coin toss.
    const p = s.a / (s.a + s.b);
    expect(p).toBeGreaterThan(0.7);
  });

  test('swapping the two dishes swaps their strengths', () => {
    const pairs: BtPair[] = [...beats('a', 'b', 8), ...beats('b', 'c', 3), ...beats('a', 'c', 5)];
    const swapped: BtPair[] = pairs.map((pair) => ({
      ...pair,
      a: pair.a === 'a' ? 'b' : pair.a === 'b' ? 'a' : pair.a,
      b: pair.b === 'a' ? 'b' : pair.b === 'b' ? 'a' : pair.b
    }));
    const before = strengths(fitBradleyTerry(['a', 'b', 'c'], pairs));
    const after = strengths(fitBradleyTerry(['a', 'b', 'c'], swapped));
    expect(after.a).toBeCloseTo(before.b, 6);
    expect(after.b).toBeCloseTo(before.a, 6);
    expect(after.c).toBeCloseTo(before.c, 6);
  });

  test('one upset does not flip a well established dish', () => {
    const result = fitBradleyTerry(['a', 'b'], [...beats('a', 'b', 20), ...beats('b', 'a', 1)]);
    const s = strengths(result);
    expect(s.a).toBeGreaterThan(s.b);
    expect(s.a / (s.a + s.b)).toBeGreaterThan(0.8);
  });

  test('a dish with no comparisons sits at the anchor, with a wide interval', () => {
    const result = fitBradleyTerry(['a', 'quiet'], [...beats('a', 'b', 5)]);
    expect(result.dishes.quiet.strength).toBeCloseTo(1, 2);
    expect(result.dishes.quiet.high).toBeGreaterThan(result.dishes.a.strength);
  });

  test('more comparisons mean a tighter interval', () => {
    // The same 3:1 win ratio, from 4 comparisons and from 40.
    const few = fitBradleyTerry(['a', 'b'], [...beats('a', 'b', 3), ...beats('b', 'a', 1)]);
    const many = fitBradleyTerry(['a', 'b'], [...beats('a', 'b', 30), ...beats('b', 'a', 10)]);
    expect(many.dishes.a.high - many.dishes.a.low).toBeLessThan(
      few.dishes.a.high - few.dishes.a.low
    );
  });

  test('a dish that never lost is capped, with an interval that says so', () => {
    const result = fitBradleyTerry(['a', 'b'], beats('a', 'b', 6));
    // The true estimate is infinite; the cap is a finite, honest stand-in.
    expect(result.dishes.a.strength).toBeGreaterThan(15);
    expect(result.dishes.a.high).toBeGreaterThan(result.dishes.a.strength * 10);
    expect(Number.isFinite(result.dishes.a.high)).toBe(true);
    expect(result.dishes.b.strength).toBeLessThan(0.05);
  });

  test('a draw counts for less than a win but not for nothing', () => {
    const win = strengths(fitBradleyTerry(['a', 'b'], [{ a: 'a', b: 'b', weight: 1 }]));
    const draw = strengths(fitBradleyTerry(['a', 'b'], [{ a: 'a', b: 'b', weight: 1, draw: true }]));
    expect(win.a).toBeGreaterThan(1);
    expect(draw.a).toBeGreaterThan(0.99);
    expect(draw.a).toBeLessThan(win.a);
  });
});

describe('the leaderboard endpoint', () => {
  test('orders the dishes and gives each one an interval', async () => {
    for (let i = 0; i < 12; i += 1) {
      await rate('meatball', `r${i}`, 5, now - i * 1000);
      await rate('tofu', `r${i}`, 2, now - i * 1000);
      await rate('salad', `r${i}`, 3, now - i * 1000);
    }
    const { status, body } = await leaderboard();
    expect(status).toBe(200);
    expect(body.dishes[0].name).toBe('Meatball');
    expect(body.dishes.map((d: any) => d.name)).toContain('Salad');
    const meatball = body.dishes[0];
    expect(meatball.low).toBeLessThanOrEqual(meatball.strength);
    expect(meatball.high).toBeGreaterThanOrEqual(meatball.strength);
    expect(meatball.comparisons).toBeGreaterThanOrEqual(MIN_COMPARISONS);
    expect(body.beta).toBe(true);
  });

  test('hides a dish with too few comparisons', async () => {
    for (let i = 0; i < 8; i += 1) {
      await rate('meatball', `r${i}`, 5, now);
      await rate('tofu', `r${i}`, 2, now);
    }
    await rate('lonely dish', 'someone', 5, now);
    const { body } = await leaderboard();
    expect(body.dishes.map((d: any) => d.name)).not.toContain('Lonely Dish');
    expect(body.totals.hidden).toBeGreaterThan(0);
    expect(body.hiddenDishes[0].name).toBe('Lonely Dish');
  });

  test('hides a dish known from one ballot, however many pairs it made', async () => {
    // One rater who scored twenty dishes gives each of them nineteen pairs, but
    // no second opinion. That must not rank.
    const many = Array.from({ length: 20 }, (_, i) => `dish ${i}`);
    for (let i = 0; i < many.length; i += 1) {
      await rate(many[i], 'one-ballot', 5 - (i % 5), now);
    }
    const { body } = await leaderboard();
    expect(body.dishes).toEqual([]);
    expect(body.totals.hidden).toBe(20);
    expect(body.hiddenDishes[0].comparisons).toBeGreaterThan(MIN_COMPARISONS);
    expect(body.hiddenDishes[0].ratings).toBe(1);
  });

  test('says so when the data cannot separate the dishes', async () => {
    for (let i = 0; i < 6; i += 1) {
      await rate('one', `r${i}`, 4, now);
      await rate('two', `r${i}`, 4, now);
    }
    const { body } = await leaderboard();
    expect(body.separated).toBe(false);
  });

  test('scores today lunch against the median lunch', async () => {
    // An old lunch of two strong dishes, and today's lunch made of two weak
    // ones. The strengths come from every pair, so the four are rated together.
    for (let i = 0; i < 10; i += 1) {
      await rate('great', `r${i}`, 5, now - 20 * DAY, 'lunch', '2026-11-01');
      await rate('poor', `r${i}`, 3, now - 20 * DAY, 'lunch', '2026-11-01');
      await rate('plain', `r${i}`, 2, now - 20 * DAY, 'lunch', '2026-11-01');
      await rate('worse', `r${i}`, 1, now - 20 * DAY, 'lunch', '2026-11-01');
    }
    // Today's lunch is those two weakest dishes.
    await rate('plain', 'late', 2, now, 'lunch', '2026-12-08');
    await rate('worse', 'late', 1, now, 'lunch', '2026-12-08');

    const { body } = await leaderboard();
    expect(body.todayLunch).not.toBeNull();
    expect(body.todayLunch.period).toBe('lunch');
    expect(body.todayLunch.dishes).toBe(2);
    // Two plain numbers on one scale, and the gap between them.
    expect(Number.isInteger(body.todayLunch.score)).toBe(true);
    expect(Number.isInteger(body.todayLunch.average)).toBe(true);
    expect(body.todayLunch.score).toBeGreaterThanOrEqual(0);
    expect(body.todayLunch.score).toBeLessThanOrEqual(100);
    // Today's lunch is below the average lunch in the history.
    expect(body.todayLunch.score).toBeLessThan(body.todayLunch.average);
    expect(body.todayLunch.percent).toBeLessThan(0);
  });

  test('caches the fit instead of rebuilding it on every view', async () => {
    for (let i = 0; i < 8; i += 1) {
      await rate('meatball', `r${i}`, 5, now);
      await rate('tofu', `r${i}`, 3, now);
    }
    const first = await leaderboard();
    expect(first.body.cached).toBe(false);
    const second = await leaderboard();
    expect(second.body.cached).toBe(true);
    expect(second.body.computedAt).toBe(first.body.computedAt);
    expect(second.body.dishes).toEqual(first.body.dishes);

    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM leaderboard_cache').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  test('a new rating shows up on the next view rather than waiting for the cache', async () => {
    for (let i = 0; i < 8; i += 1) {
      await rate('meatball', `r${i}`, 5, now);
      await rate('tofu', `r${i}`, 3, now);
    }
    await leaderboard();
    await rate('tofu', 'late', 1, now);
    const { body } = await leaderboard();
    expect(body.cached).toBe(false);
    expect(body.totals.ratings).toBe(17);
  });

  test('never writes a rating', async () => {
    await rate('meatball', 'r1', 5, now);
    await rate('tofu', 'r1', 2, now);
    const before = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM dish_ratings').first<{ n: number }>();
    await leaderboard();
    const after = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM dish_ratings').first<{ n: number }>();
    expect(Number(after?.n)).toBe(Number(before?.n));
  });

  test('answers with an empty table rather than failing when nobody has rated', async () => {
    const { status, body } = await leaderboard();
    expect(status).toBe(200);
    expect(body.dishes).toEqual([]);
    expect(body.totals.ratings).toBe(0);
    expect(body.todayLunch).toBeNull();
  });
});
