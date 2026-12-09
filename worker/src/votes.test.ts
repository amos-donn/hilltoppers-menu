import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import worker from './index';
import { ensureVotesSchema, schoolToday, type VotesEnv } from './votes';

let mf: Miniflare;
let env: VotesEnv;

const DAY = schoolToday();
const PAST = '2020-01-01';

function req(path: string, method = 'GET', body?: unknown, device?: string): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (device) headers['X-Device-ID'] = device;
  return new Request(`https://example.org${path}`, {
    method,
    headers,
    ...(body !== undefined
      ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
      : {})
  });
}

const vote = (side: unknown, device = 'device-1') => worker.fetch(req('/api/votes', 'POST', { side }, device), env);
const day = (date?: string, device?: string) =>
  worker.fetch(req(`/api/votes/day${date ? `?date=${date}` : ''}`, 'GET', undefined, device), env);
const bodyOf = async (r: Response) => (await r.json()) as any;

/** The poll only opens when the day's menu is in D1, the same signal the widget uses. */
async function menuUp(date = DAY) {
  await env.RATINGS_DB.prepare('INSERT OR REPLACE INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)')
    .bind(date, '{}', Date.now())
    .run();
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  env = { RATINGS_DB: await mf.getD1Database('RATINGS_DB') } as unknown as VotesEnv;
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
    env.RATINGS_DB.prepare('DELETE FROM votes'),
    env.RATINGS_DB.prepare('DELETE FROM side_scores'),
    env.RATINGS_DB.prepare('DELETE FROM dish_ratings'),
    env.RATINGS_DB.prepare('DELETE FROM rater_writes'),
    env.RATINGS_DB.prepare('DELETE FROM menu_days')
  ]);
});

describe('the vote', () => {
  test('is stored and shows in the day split', async () => {
    await menuUp();
    const res = await vote('classicKitchen');
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body).toMatchObject({
      date: DAY,
      open: true,
      reason: null,
      total: 1,
      mine: 'classicKitchen',
      split: { classicKitchen: 1, globalFare: 0 },
      shares: { classicKitchen: 1, globalFare: 0 }
    });
  });

  test('replaces the same device instead of counting twice', async () => {
    await menuUp();
    await vote('classicKitchen', 'phone-a');
    await vote('globalFare', 'phone-a');
    const body = await bodyOf(await day(undefined, 'phone-a'));
    expect(body.total).toBe(1);
    expect(body.split).toEqual({ classicKitchen: 0, globalFare: 1 });
    expect(body.mine).toBe('globalFare');

    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM votes').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  test('counts two devices as two votes', async () => {
    await menuUp();
    await vote('classicKitchen', 'phone-a');
    const body = await bodyOf(await vote('globalFare', 'phone-b'));
    expect(body.total).toBe(2);
    expect(body.shares).toEqual({ classicKitchen: 0.5, globalFare: 0.5 });
  });

  test('refuses when the day has no menu', async () => {
    const res = await vote('classicKitchen');
    expect(res.status).toBe(409);
    expect(await bodyOf(res)).toMatchObject({ reason: 'menu-not-up' });
    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM votes').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(0);
  });

  test('refuses without a device id, or with a bad one', async () => {
    await menuUp();
    expect((await worker.fetch(req('/api/votes', 'POST', { side: 'globalFare' }), env)).status).toBe(400);
    expect((await vote('globalFare', 'bad id with spaces')).status).toBe(400);
    expect((await vote('globalFare', 'x'.repeat(65))).status).toBe(400);
  });

  test('refuses an unknown side and a body that is not JSON', async () => {
    await menuUp();
    expect((await vote('greens')).status).toBe(400);
    expect((await vote('global fare')).status).toBe(400);
    expect((await worker.fetch(req('/api/votes', 'POST', 'not json', 'device-1'), env)).status).toBe(400);
  });

  test('refuses a large body', async () => {
    await menuUp();
    const res = await worker.fetch(
      req('/api/votes', 'POST', { side: 'classicKitchen', pad: 'x'.repeat(2000) }, 'device-1'),
      env
    );
    expect(res.status).toBe(413);
  });

  test('stops a device that keeps changing its vote', async () => {
    await menuUp();
    // The first vote inserts; each later one is a change, and 20 changes pass.
    for (let i = 0; i < 21; i++) {
      const res = await vote(i % 2 ? 'globalFare' : 'classicKitchen', 'flipper');
      expect(res.status).toBe(200);
    }
    const res = await vote('globalFare', 'flipper');
    expect(res.status).toBe(429);
    const body = await bodyOf(res);
    expect(body.total).toBe(1);
    // Twenty-two round trips through a local database: the default five-second
    // limit is a coin toss, and a timeout here leaks votes into the next test.
  }, 30_000);
});

describe('removing a vote', () => {
  const del = (device?: string) => worker.fetch(req('/api/votes', 'DELETE', undefined, device), env);

  test('takes the vote back and the split drops', async () => {
    await menuUp();
    await vote('classicKitchen', 'phone-a');
    await vote('globalFare', 'phone-b');

    const res = await del('phone-a');
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body).toMatchObject({ total: 1, split: { classicKitchen: 0, globalFare: 1 }, mine: null });

    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM votes').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  test('can be pressed again without an error', async () => {
    await menuUp();
    await vote('globalFare', 'phone-a');
    expect((await del('phone-a')).status).toBe(200);
    const second = await del('phone-a');
    expect(second.status).toBe(200);
    expect((await bodyOf(second)).total).toBe(0);
  });

  test('needs a device id', async () => {
    await menuUp();
    await vote('globalFare', 'phone-a');
    expect((await del()).status).toBe(400);
    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM votes').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  test('is refused once the day\'s menu is gone', async () => {
    await menuUp();
    await vote('classicKitchen', 'phone-a');
    await env.RATINGS_DB.prepare('DELETE FROM menu_days').run();

    const res = await del('phone-a');
    expect(res.status).toBe(409);
    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM votes').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });
});

describe('this device\'s own record', () => {
  const seed = (day: string, side: string, device = 'phone-a') =>
    env.RATINGS_DB.prepare(
      'INSERT INTO votes (day, person, side, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(day, device, side, 1, 1)
      .run();

  const shift = (date: string, days: number) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  test('counts a streak over the days the device voted', async () => {
    await seed(shift(DAY, -3), 'classicKitchen');
    await seed(shift(DAY, -2), 'classicKitchen');
    await seed(shift(DAY, -1), 'globalFare');
    await menuUp();
    const body = await bodyOf(await worker.fetch(req('/api/votes/day', 'GET', undefined, 'phone-a'), env));
    expect(body.stats).toMatchObject({ daysVoted: 3, streak: 3 });
  });

  test('a gap ends the streak', async () => {
    await seed(shift(DAY, -6), 'classicKitchen');
    await seed(shift(DAY, -1), 'classicKitchen');
    await menuUp();
    const body = await bodyOf(await worker.fetch(req('/api/votes/day', 'GET', undefined, 'phone-a'), env));
    expect(body.stats).toMatchObject({ daysVoted: 2, streak: 1 });
  });

  test('counts only closed days where one side took more votes', async () => {
    const twoAgo = shift(DAY, -2);
    const oneAgo = shift(DAY, -1);
    await seed(twoAgo, 'classicKitchen');
    await seed(oneAgo, 'classicKitchen');
    // Two days ago: Classic 2 to 1, so the device called it.
    await seed(twoAgo, 'classicKitchen', 'other-1');
    await seed(twoAgo, 'globalFare', 'other-2');
    // Yesterday: a tie, so it is nobody's call.
    await seed(oneAgo, 'globalFare', 'other-3');
    await menuUp();
    const body = await bodyOf(await worker.fetch(req('/api/votes/day', 'GET', undefined, 'phone-a'), env));
    expect(body.stats).toMatchObject({ called: 1, callable: 1 });
  });

  test('is null without a device id', async () => {
    await menuUp();
    expect((await bodyOf(await day())).stats).toBeNull();
  });
});

describe('the window', () => {
  test('today is open once the menu is up', async () => {
    await menuUp();
    expect(await bodyOf(await day())).toMatchObject({ open: true, reason: null });
  });

  test('today is not open before the menu is up', async () => {
    expect(await bodyOf(await day())).toMatchObject({ open: false, reason: 'menu-not-up' });
  });

  test('a past day is closed and still readable', async () => {
    await env.RATINGS_DB.prepare(
      'INSERT INTO votes (day, person, side, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(PAST, 'phone-a', 'globalFare', 1, 1)
      .run();

    const body = await bodyOf(await day(PAST));
    expect(body).toMatchObject({ date: PAST, open: false, reason: 'closed', total: 1 });
    expect(body.mine).toBeNull();
    // A closed day cannot take a vote, and the route has no way to ask for one.
    const res = await worker.fetch(req('/api/votes', 'POST', { side: 'classicKitchen' }, 'phone-a'), env);
    expect(res.status).toBe(409);
  });

  test('a future day is not open', async () => {
    expect(await bodyOf(await day('2099-01-01'))).toMatchObject({ open: false, reason: 'not-open' });
  });

  test('rejects a malformed date', async () => {
    expect((await worker.fetch(req('/api/votes/day?date=today'), env)).status).toBe(400);
  });

  test('tells a device its own vote back, and nobody else', async () => {
    await menuUp();
    await vote('globalFare', 'phone-a');
    expect((await bodyOf(await day(undefined, 'phone-a'))).mine).toBe('globalFare');
    expect((await bodyOf(await day(undefined, 'phone-b'))).mine).toBeNull();
    // No device id leaves the server.
    const raw = JSON.stringify(await bodyOf(await day(undefined, 'phone-a')));
    expect(raw).not.toContain('phone-a');
  });
});

describe('the prediction', () => {
  test('is not ready with no votes', async () => {
    expect((await bodyOf(await day())).prediction).toMatchObject({ ready: false, days: 0, daysNeeded: 14 });
  });

  test('stays not ready on a handful of days', async () => {
    await menuUp();
    await vote('classicKitchen');
    // A day needs three votes before it counts toward the run of days.
    await vote('classicKitchen', 'phone-b');
    const body = await bodyOf(await day());
    expect(body.prediction).toMatchObject({ ready: false, days: 0 });
  });
});

describe('history', () => {
  test('lists each day with its split and shares, in date order', async () => {
    await env.RATINGS_DB.batch([
      env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(
        '2026-12-01',
        'a',
        'classicKitchen',
        1,
        1
      ),
      env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(
        '2026-12-01',
        'b',
        'globalFare',
        1,
        1
      ),
      env.RATINGS_DB.prepare('INSERT INTO votes (day, person, side, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(
        '2026-12-02',
        'a',
        'classicKitchen',
        1,
        1
      )
    ]);

    const body = await bodyOf(await worker.fetch(req('/api/votes/history'), env));
    expect(body.days.map((d: any) => d.date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(body.days[0]).toMatchObject({ total: 2, shares: { classicKitchen: 0.5, globalFare: 0.5 } });
    expect(body.prediction.ready).toBe(false);
  });
});

const score = (value: unknown, device = 'device-1') =>
  worker.fetch(req('/api/side-scores', 'POST', { score: value }, device), env);
const dropScore = (device = 'device-1') =>
  worker.fetch(req('/api/side-scores', 'DELETE', undefined, device), env);
const scoresDay = (date?: string, device?: string) =>
  worker.fetch(req(`/api/side-scores/day${date ? `?date=${date}` : ''}`, 'GET', undefined, device), env);

describe('the side score', () => {
  test('needs a vote first', async () => {
    await menuUp();
    const res = await score(4);
    expect(res.status).toBe(409);
    expect((await bodyOf(res)).error).toMatch(/Pick a side first/);
  });

  test('is stored on the vote day, with the side it was about', async () => {
    await menuUp();
    await vote('globalFare');
    const res = await score(4);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.sideScore).toMatchObject({ side: 'globalFare', score: 4 });
    expect(body.sideScore.at).toBeGreaterThan(0);
    expect(body.sideScores).toEqual({
      classicKitchen: { n: 0, mean: null },
      globalFare: { n: 1, mean: 4 }
    });
  });

  test('takes a whole number from 1 to 5 only', async () => {
    await menuUp();
    await vote('classicKitchen');
    for (const bad of [0, 6, 3.5, '4', null]) {
      const res = await score(bad);
      expect(res.status).toBe(400);
    }
    expect((await bodyOf(await day()))?.sideScore).toBeNull();
  });

  test('can be changed the same day, and counts once', async () => {
    await menuUp();
    await vote('classicKitchen');
    await score(2);
    const body = await bodyOf(await score(5));
    expect(body.sideScore.score).toBe(5);
    expect(body.sideScores.classicKitchen).toEqual({ n: 1, mean: 5 });
    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM side_scores').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  test('comes back on the day payload after a reload', async () => {
    await menuUp();
    await vote('classicKitchen', 'phone-a');
    await score(3, 'phone-a');
    const mine = await bodyOf(await day(undefined, 'phone-a'));
    expect(mine.sideScore).toMatchObject({ side: 'classicKitchen', score: 3 });
    const other = await bodyOf(await day(undefined, 'phone-b'));
    expect(other.sideScore).toBeNull();
    expect(other.sideScores.classicKitchen).toEqual({ n: 1, mean: 3 });
  });

  test('goes with the vote when the vote is removed', async () => {
    await menuUp();
    await vote('classicKitchen');
    await score(4);
    const body = await bodyOf(await worker.fetch(req('/api/votes', 'DELETE', undefined, 'device-1'), env));
    expect(body.sideScore).toBeNull();
    const rows = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM side_scores').first<{ n: number }>();
    expect(Number(rows?.n)).toBe(0);
  });

  test('goes when the person switches to the other side', async () => {
    await menuUp();
    await vote('classicKitchen');
    await score(1);
    const body = await bodyOf(await vote('globalFare'));
    expect(body.mine).toBe('globalFare');
    expect(body.sideScore).toBeNull();
  });

  test('keeps the vote when only the score is taken back', async () => {
    await menuUp();
    await vote('classicKitchen');
    await score(4);
    const body = await bodyOf(await dropScore());
    expect(body.mine).toBe('classicKitchen');
    expect(body.sideScore).toBeNull();
  });

  test('reads back per day from its own route', async () => {
    await menuUp();
    await vote('classicKitchen', 'a');
    await vote('globalFare', 'b');
    await vote('globalFare', 'c');
    await score(2, 'a');
    await score(5, 'b');
    await score(4, 'c');
    const body = await bodyOf(await scoresDay(undefined, 'b'));
    expect(body.total).toBe(3);
    expect(body.scores).toEqual({
      classicKitchen: { n: 1, mean: 2 },
      globalFare: { n: 2, mean: 4.5 }
    });
    expect(body.mine).toMatchObject({ side: 'globalFare', score: 5 });
    expect((await bodyOf(await scoresDay(PAST))).total).toBe(0);
  });

  test('is off before the menu is up', async () => {
    const res = await score(4);
    expect(res.status).toBe(409);
  });
});

describe('one person id', () => {
  const asPerson = (path: string, method: string, body: unknown, id: string, header = 'X-Person-ID') =>
    worker.fetch(
      new Request(`https://example.org${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', [header]: id },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }),
      env
    );

  const rowPerson = async (table: string) => {
    const row = await env.RATINGS_DB.prepare(`SELECT person FROM ${table} LIMIT 1`).first<{ person: string }>();
    return row?.person ?? null;
  };

  test('a vote and a dish rating from one browser share the id', async () => {
    await menuUp();
    const id = 'one-person';
    expect((await asPerson('/api/votes', 'POST', { side: 'classicKitchen' }, id)).status).toBe(200);
    expect(
      (await asPerson('/api/ratings', 'POST', { dish: 'Brown Rice', rating: 4 }, id)).status
    ).toBe(200);

    expect(await rowPerson('votes')).toBe(id);
    expect(await rowPerson('dish_ratings')).toBe(id);
    expect(await rowPerson('side_scores')).toBeNull();
  });

  test('a side score joins the same person too', async () => {
    await menuUp();
    const id = 'one-person-score';
    await asPerson('/api/votes', 'POST', { side: 'globalFare' }, id);
    await asPerson('/api/side-scores', 'POST', { score: 5 }, id);
    await asPerson('/api/ratings', 'POST', { dish: 'Broccoli', rating: 2 }, id);

    expect(await rowPerson('votes')).toBe(id);
    expect(await rowPerson('side_scores')).toBe(id);
    expect(await rowPerson('dish_ratings')).toBe(id);
  });

  test('an old header is read as the same id', async () => {
    await menuUp();
    const id = 'legacy-person';
    // The poll used X-Device-ID, the ratings page X-Rater-ID. Both still work.
    await asPerson('/api/votes', 'POST', { side: 'classicKitchen' }, id, 'X-Device-ID');
    await asPerson('/api/ratings', 'POST', { dish: 'Broccoli', rating: 3 }, id, 'X-Rater-ID');

    expect(await rowPerson('votes')).toBe(id);
    expect(await rowPerson('dish_ratings')).toBe(id);
  });

  test('the read paths give the person their own rows', async () => {
    await menuUp();
    const id = 'read-back';
    await asPerson('/api/votes', 'POST', { side: 'classicKitchen' }, id);
    await asPerson('/api/side-scores', 'POST', { score: 2 }, id);
    await asPerson('/api/ratings', 'POST', { dish: 'Broccoli', rating: 5 }, id);

    const day = await bodyOf(await asPerson('/api/votes/day', 'GET', undefined, id));
    expect(day.mine).toBe('classicKitchen');
    expect(day.sideScore).toMatchObject({ side: 'classicKitchen', score: 2 });

    const ratings = await bodyOf(
      await asPerson('/api/ratings?dishes=' + encodeURIComponent('broccoli'), 'GET', undefined, id)
    );
    expect(ratings.ratings.broccoli).toMatchObject({ count: 1, average: 5, myRating: 5 });

    // A different person sees the crowd, not this rating as their own.
    const other = await bodyOf(
      await asPerson('/api/ratings?dishes=' + encodeURIComponent('broccoli'), 'GET', undefined, 'someone-else')
    );
    expect(other.ratings.broccoli).toMatchObject({ count: 1, average: 5, myRating: null });
  });
});

describe('the schema', () => {
  test('is idempotent, so a deploy needs no migration step', async () => {
    await ensureVotesSchema(env);
    await ensureVotesSchema(env);
    const row = await env.RATINGS_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'votes'"
    ).first<{ name: string }>();
    expect(row?.name).toBe('votes');
  });
});
