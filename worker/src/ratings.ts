/**
 * Star ratings for menu dishes.
 *
 * The menu widget catalogues each day's dishes as it loads them, then reads
 * and writes ratings against those dishes. A dish is keyed by its normalised
 * name, so "Scrambled Eggs" keeps one rating history across every day it is
 * served.
 *
 * Reads never aggregate the ratings table. The numbers a page shows are built
 * by the cron into `snapshot_cache` (`snapshots.ts`) and a read route fetches
 * one row and returns it with the time it was computed. A write costs one row:
 * it stamps `cache_state.dirty_at` and the cron rebuilds on its next tick, at
 * most once every ten minutes.
 *
 * What still reads `dish_ratings` on a request is narrow and index-backed: one
 * dish's own rows (history, and the fresh count returned after a write), or the
 * caller's own rows (`/api/ratings` with a person id). None of them scan.
 */

import { json, preflight } from './http';
import { ensurePersonSchema, readPersonId } from './person';
import {
  MAX_DISH_ID_LENGTH,
  dishId,
  ensureRatingsSchema,
  periodMatcher,
  resolveScope,
  schoolToday,
  stationMatcher,
  type Period,
  type RatingsEnv
} from './shared';
import {
  aggSnapshot,
  dailySnapshot,
  dishListSnapshot,
  statsSnapshot,
  timelineSnapshot,
  todayAggSnapshot,
  type DailyFilter
} from './snapshots';
import { cachedJson, markRatingsDirty } from './cache';

export { dishId, ensureRatingsSchema, ratingsSchemaStatements, resetRatingsSchemaCache } from './shared';
export type { RatingsEnv } from './shared';

const MAX_DISHES_PER_QUERY = 200;
const MAX_CATALOG_DISHES = 300;
const MAX_WRITES_PER_DAY = 300;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

/**
 * Rater ids are random per-browser tokens that the API trusts without any
 * proof, so they double as a write credential: anyone holding one can post as
 * that browser. The dashboard never needs to tell two raters apart beyond
 * "these were different raters", so only a short prefix leaves the server.
 */
function shortPerson(id: string): string {
  return id.slice(0, 8);
}

/**
 * A rating time floored to the start of its minute.
 *
 * History points are bucketed by minute, not by day: on a dish rated a handful
 * of times the interesting shape is how the average moved over an evening, and
 * a day bucket collapses all of it into a single dot. The bucket start is the
 * point's x position, so it sits exactly under the minute that labels it.
 *
 * Offsets are whole minutes, so flooring in UTC lands on the same boundary the
 * caller's clock would.
 */
const MINUTE_MS = 60_000;

function minuteStart(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

function parseDishList(value: string | null): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const dishes: string[] = [];
  for (const part of value.split(',')) {
    const id = dishId(part);
    if (!id || id.length > MAX_DISH_ID_LENGTH) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    dishes.push(id);
    if (dishes.length >= MAX_DISHES_PER_QUERY) break;
  }
  return dishes;
}

interface MyRatingRow {
  dish_id: string;
  rating: number;
}

/**
 * The rating for every requested dish: how many people rated it, the average
 * to one decimal, and — when the caller sends a rater id — that rater's own
 * rating so the widget can highlight their stars.
 *
 * The default is the request's day: a first page load must not read across all
 * days, and a page showing today's menu wants today's ratings. `scope=all` is
 * the deliberate ask for the lifetime figure, and it is what a history view
 * sends.
 *
 * Either way the counts come from one cached row rather than a grouped scan.
 * Only the caller's own rating is read live, and it is looked up by person, so
 * it costs that person's rows and nothing more. The reply says when the counts
 * were computed: a rating cast a minute ago can be missing from them, and the
 * page can tell by reading `asOf`.
 */
export async function getRatings(request: Request, env: RatingsEnv): Promise<Response> {
  const url = new URL(request.url);
  const dishes = parseDishList(url.searchParams.get('dishes'));
  if (!dishes.length) {
    return json({ ratings: {} }, 200);
  }

  const scope = resolveScope(request);
  const snapshot = url.searchParams.get('scope') === 'all'
    ? await aggSnapshot(env)
    : await todayAggSnapshot(env, scope);
  const counts = (snapshot.payload.ratings ?? {}) as Record<
    string,
    { count: number; average: number }
  >;

  const ratings: Record<string, { count: number; average: number; myRating: number | null }> = {};
  for (const id of dishes) {
    const entry = counts[id];
    if (!entry) continue;
    ratings[id] = { count: entry.count, average: entry.average, myRating: null };
  }

  const personId = readPersonId(request);
  if (personId) {
    const mine = await env.RATINGS_DB
      .prepare(
        `SELECT dish_id, rating FROM dish_ratings
         WHERE person = ? AND dish_id IN (${placeholders(dishes.length)})`
      )
      .bind(personId, ...dishes)
      .all<MyRatingRow>();
    for (const row of mine.results ?? []) {
      const entry = ratings[row.dish_id];
      if (entry) entry.myRating = Number(row.rating) || null;
    }
  }

  return cachedJson({ ratings }, snapshot.computedAt);
}

/** The count and average for one dish, from that dish's rows only. */
async function dishAggregate(
  env: RatingsEnv,
  id: string
): Promise<{ count: number; average: number }> {
  const aggregate = await env.RATINGS_DB
    .prepare('SELECT COUNT(*) AS count, AVG(rating) AS average FROM dish_ratings WHERE dish_id = ?')
    .bind(id)
    .first<{ count: number; average: number }>();
  return {
    count: Number(aggregate?.count) || 0,
    average: Math.round((Number(aggregate?.average) || 0) * 10) / 10
  };
}

/**
 * Records the caller's rating for one dish, replacing their previous rating
 * for it, and returns the dish's updated aggregate so the widget can repaint
 * without a second request.
 *
 * The returned figure is read from the dish's own rows, not from the cache, so
 * it is true the moment it is sent even though the page caches lag by a tick.
 */
export async function postRating(request: Request, env: RatingsEnv): Promise<Response> {
  const personId = readPersonId(request);
  if (!personId) {
    return json({ error: 'Missing person id.' }, 400);
  }

  let body: { dish?: unknown; rating?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }

  const id = typeof body.dish === 'string' ? dishId(body.dish) : '';
  const rating = Number(body.rating);
  if (!id || id.length > MAX_DISH_ID_LENGTH) {
    return json({ error: 'A dish name is required.' }, 400);
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return json({ error: 'Rating must be a whole number from 1 to 5.' }, 400);
  }

  // The write cap rolls over with the school's day, so it clears at the hall's
  // midnight rather than at 7pm local.
  const day = schoolToday();
  const usage = await env.RATINGS_DB
    .prepare('SELECT count FROM rater_writes WHERE person = ? AND day = ?')
    .bind(personId, day)
    .first<{ count: number }>();
  if ((Number(usage?.count) || 0) >= MAX_WRITES_PER_DAY) {
    return json({ error: 'Too many ratings today. Try again tomorrow.' }, 429);
  }

  await env.RATINGS_DB.batch([
    env.RATINGS_DB
      .prepare(
        `INSERT INTO dish_ratings (dish_id, person, rating, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (dish_id, person)
         DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at`
      )
      .bind(id, personId, rating, Date.now()),
    env.RATINGS_DB
      .prepare(
        `INSERT INTO rater_writes (person, day, count) VALUES (?, ?, 1)
         ON CONFLICT (person, day) DO UPDATE SET count = count + 1`
      )
      .bind(personId, day)
  ]);

  // One row: the cron rebuilds the pages, not this request.
  await markRatingsDirty(env);

  const aggregate = await dishAggregate(env, id);
  return json({ rating: { ...aggregate, myRating: rating } }, 200);
}

/**
 * Removes the caller's rating for one dish and returns the updated aggregate.
 * Deleting a rating does not refund the daily write cap, so clearing and
 * re-rating in a loop still costs writes like any other change.
 */
export async function deleteRating(request: Request, env: RatingsEnv): Promise<Response> {
  const personId = readPersonId(request);
  if (!personId) {
    return json({ error: 'Missing person id.' }, 400);
  }

  let body: { dish?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }

  const id = typeof body.dish === 'string' ? dishId(body.dish) : '';
  if (!id || id.length > MAX_DISH_ID_LENGTH) {
    return json({ error: 'A dish name is required.' }, 400);
  }

  await env.RATINGS_DB
    .prepare('DELETE FROM dish_ratings WHERE dish_id = ? AND person = ?')
    .bind(id, personId)
    .run();

  await markRatingsDirty(env);

  const aggregate = await dishAggregate(env, id);
  return json({ rating: { ...aggregate, myRating: null } }, 200);
}

/**
 * Catalogues the dishes served on a day. The widget calls this once per day
 * it renders, so a dish enters the catalogue the first time it is posted to
 * the menu and keeps its ratings when it comes back.
 *
 * Dishes can be sent either flat (`dishes`) or grouped by the kitchen station
 * that served them (`stations`). The grouped form is what lets the dashboard
 * break ratings down per side; a dish on both stations is recorded under both.
 */
export async function catalogDishes(request: Request, env: RatingsEnv): Promise<Response> {
  let body: {
    date?: unknown;
    dishes?: unknown;
    stations?: unknown;
    periods?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: 'Invalid JSON.' }, 400);
  }

  const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
    ? body.date
    : null;
  if (!date) {
    return json({ error: 'A YYYY-MM-DD date is required.' }, 400);
  }
  // A caller may group by station, by meal, by both, or send a flat list; any
  // one of the three shapes is enough, so none is required on its own.
  const hasStations = body.stations !== undefined && typeof body.stations === 'object';
  const hasPeriods = body.periods !== undefined && typeof body.periods === 'object';
  if (!Array.isArray(body.dishes) && !hasStations && !hasPeriods) {
    return json({ error: 'dishes must be an array.' }, 400);
  }

  // id -> the set of stations it was reported under on this day, so a dish on
  // both stations is recorded under both.
  const stationOf = new Map<string, Set<string>>();
  // id -> the set of meal periods it was listed in on this day. A dish served
  // at both lunch and dinner is recorded under both.
  const periodOf = new Map<string, Set<string>>();
  const names = new Map<string, string>();
  const add = (value: unknown, station?: string, period?: string) => {
    if (typeof value !== 'string') return;
    const name = value.trim();
    const id = dishId(name);
    if (!id || id.length > MAX_DISH_ID_LENGTH) return;
    if (!names.has(id)) names.set(id, name);
    if (station) {
      const set = stationOf.get(id) ?? new Set<string>();
      set.add(station);
      stationOf.set(id, set);
    }
    if (period) {
      const set = periodOf.get(id) ?? new Set<string>();
      set.add(period);
      periodOf.set(id, set);
    }
  };

  if (Array.isArray(body.dishes)) {
    for (const value of body.dishes) add(value);
  }
  if (body.stations && typeof body.stations === 'object') {
    for (const [station, list] of Object.entries(body.stations as Record<string, unknown>)) {
      if (!Array.isArray(list) || !station.trim()) continue;
      for (const value of list) add(value, station.trim());
    }
  }
  // Only the three known periods are recorded, so a stray value cannot fill the
  // table with rows nothing can ever filter on.
  if (body.periods && typeof body.periods === 'object') {
    for (const [period, list] of Object.entries(body.periods as Record<string, unknown>)) {
      const known = periodMatcher(period);
      if (!Array.isArray(list) || !known) continue;
      for (const value of list) add(value, undefined, known);
    }
  }

  const dishes = [...names.entries()].slice(0, MAX_CATALOG_DISHES);
  if (!dishes.length) {
    return json({ catalogued: 0 }, 200);
  }

  const statements = [];
  for (const [id, name] of dishes) {
    const sides = [...(stationOf.get(id) ?? [])];
    const periods = [...(periodOf.get(id) ?? [])];
    statements.push(
      env.RATINGS_DB
        .prepare(
          `INSERT INTO dishes (id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen`
        )
        .bind(id, name, date, date),
      env.RATINGS_DB
        .prepare('INSERT OR IGNORE INTO dish_days (dish_id, day) VALUES (?, ?)')
        .bind(id, date),
      ...sides.map((station) =>
        env.RATINGS_DB
          .prepare('INSERT OR IGNORE INTO dish_stations (dish_id, station, day) VALUES (?, ?, ?)')
          .bind(id, station, date)
      ),
      ...periods.map((period) =>
        env.RATINGS_DB
          .prepare('INSERT OR IGNORE INTO dish_periods (dish_id, period, day) VALUES (?, ?, ?)')
          .bind(id, period, date)
      )
    );
  }
  await env.RATINGS_DB.batch(statements);

  // The catalogue is what the dish list and the station breakdown are built
  // from, so this rebuild re-reads those tables once; a rating write does not.
  await markRatingsDirty(env, { catalog: true });

  return json({ catalogued: dishes.length }, 200);
}

/**
 * Aggregate counts for the dashboard, served from one cached row.
 *
 * Every figure is returned twice: all-time, and restricted to the ratings cast
 * on the request's day (`today`). `stations` breaks the same numbers down per
 * kitchen station, and each station carries its own `today` block. A dish
 * served on both stations counts toward both, so the station totals can exceed
 * the overall totals — they are a per-side view, not a partition.
 *
 * The caller gets `asOf`, so a figure from the last rebuild is never presented
 * as if it were read live.
 */
export async function ratingStats(request: Request, env: RatingsEnv): Promise<Response> {
  const scope = resolveScope(request);
  const snapshot = await statsSnapshot(env, scope);
  return cachedJson(snapshot.payload, snapshot.computedAt);
}

/**
 * Per-minute rating history for one dish or one station, for the dashboard's
 * timeline graphs and per-dish drill-down.
 *
 * Each point carries the bucket's own average and the running average up to and
 * including that bucket. The running figure is the one to plot as "the average
 * over time": a bucket's own average swings wildly over two or three ratings,
 * while the running average is what a reader means by the number having moved.
 *
 * Points are bucketed by minute in the caller's timezone (same reason as
 * `resolveScope`), not by day. A day bucket makes a dish rated three times over
 * dinner a single dot, which hides the only shape there is to see; a minute is
 * still coarse enough that a rating spree does not spray the graph with points.
 *
 * A point also carries its `day`, so the dashboard can tell a quiet Tuesday from
 * a quiet month: a gap of minutes and a gap of days look the same on a line
 * chart drawn by index.
 *
 * One dish is read live: the query is an index lookup on that dish and the
 * drill-down is where a fresh number matters. A station or a meal spans many
 * dishes, so its timeline comes from the cache like the other page numbers.
 */
export async function ratingHistory(request: Request, env: RatingsEnv): Promise<Response> {
  const url = new URL(request.url);
  const scope = resolveScope(request);
  const dishParam = url.searchParams.get('dish');
  const stationParam = url.searchParams.get('station');
  const periodParam = url.searchParams.get('period');

  if (!dishParam && !stationParam && !periodParam) {
    return json({ error: 'A dish, station or period is required.' }, 400);
  }

  if (!dishParam) {
    if (stationParam) {
      const match = stationMatcher(String(stationParam));
      if (!match) return json({ error: 'Unknown station.' }, 400);
      const snapshot = await timelineSnapshot(env, scope, 'station', match);
      return cachedJson(snapshot.payload, snapshot.computedAt);
    }
    const match = periodMatcher(String(periodParam));
    if (!match) return json({ error: 'Unknown period.' }, 400);
    const snapshot = await timelineSnapshot(env, scope, 'period', match);
    return cachedJson(snapshot.payload, snapshot.computedAt);
  }

  const id = dishId(dishParam);
  if (!id || id.length > MAX_DISH_ID_LENGTH) {
    return json({ error: 'A valid dish is required.' }, 400);
  }
  const named = await env.RATINGS_DB
    .prepare('SELECT name FROM dishes WHERE id = ?')
    .bind(id)
    .first<{ name: string }>();
  // Fall back to the id so an uncatalogued dish still resolves.
  const label = named?.name ?? id;

  // SQLite's modifier is the negation of the browser's getTimezoneOffset. It is
  // bound first because it sits in the outer SELECT list; `date()`/`strftime()`
  // also need it so the timestamps they render are the caller's wall clock.
  const dayModifier = `${-scope.offset} minutes`;
  const timelineRows = await env.RATINGS_DB
    .prepare(
      `WITH per_minute AS (
         SELECT strftime('%Y-%m-%dT%H:%M', updated_at / 1000, 'unixepoch', ?) AS minute,
                date(updated_at / 1000, 'unixepoch', ?) AS day,
                COUNT(*) AS count,
                AVG(rating) AS average,
                MAX(updated_at) AS last_at
         FROM dish_ratings
         WHERE dish_id = ?
         GROUP BY 1
       )
       SELECT minute,
              day,
              count,
              average,
              last_at,
              SUM(count) OVER (ORDER BY minute) AS running_count,
              SUM(average * count) OVER (ORDER BY minute)
                / SUM(count) OVER (ORDER BY minute) AS running
       FROM per_minute
       ORDER BY minute`
    )
    .bind(dayModifier, dayModifier, id)
    .all<{
      minute: string;
      day: string;
      count: number;
      average: number;
      last_at: number;
      running_count: number;
      running: number;
    }>();

  const timeline = (timelineRows.results ?? []).map((r) => {
    // The bucket start is the x position, so the point sits under the minute
    // that labels it. `rawAt` keeps the real instant: a bucket labelled 12:01
    // can hold a rating cast at 12:01:47.
    const rawAt = Number(r.last_at) || 0;
    return {
      at: minuteStart(rawAt),
      minute: r.minute,
      rawAt,
      day: r.day,
      count: Number(r.count) || 0,
      average: Math.round((Number(r.average) || 0) * 10) / 10,
      running: Math.round((Number(r.running) || 0) * 10) / 10,
      runningCount: Number(r.running_count) || 0
    };
  });

  const summary = timeline.length
    ? { count: timeline[timeline.length - 1].runningCount, average: timeline[timeline.length - 1].running }
    : { count: 0, average: 0 };

  // The individual rows are only meaningful for a single dish; a station can
  // hold thousands and the dashboard only graphs those.
  const ratingRows = await env.RATINGS_DB
    .prepare(
      `SELECT person, rating, updated_at FROM dish_ratings
       WHERE dish_id = ? ORDER BY updated_at DESC LIMIT 500`
    )
    .bind(id)
    .all<{ person: string; rating: number; updated_at: number }>();
  const ratings = (ratingRows.results ?? []).map((r) => ({
    rater: shortPerson(r.person),
    rating: Number(r.rating) || 0,
    updatedAt: Number(r.updated_at) || 0
  }));

  return json(
    {
      scope: 'dish',
      label,
      date: scope.date,
      count: summary.count,
      average: summary.average,
      timeline,
      ratings
    },
    200
  );
}

/**
 * Every dish in the catalogue with its rating, newest first. Not used by the
 * widget; it makes the catalogue inspectable from a browser.
 *
 * `scope=today` narrows the whole listing to the dishes served on the request's
 * day and to the ratings cast that day. The two are deliberately different
 * filters: the dish list comes from `dish_days` (what the menu served) while the
 * ratings come from the `updated_at` window (what people rated), so a dish that
 * is on today's menu but has not been rated today reports zero rather than
 * disappearing. Nothing here is aggregated on the request: the cron builds both
 * lists.
 */
export async function listDishes(request: Request, env: RatingsEnv): Promise<Response> {
  const url = new URL(request.url);
  const scope = resolveScope(request);
  const todayOnly = url.searchParams.get('scope') === 'today';

  // `period=breakfast|lunch|dinner` narrows to the dishes the widget listed
  // under that meal. An unknown period is rejected rather than ignored, so a
  // typo shows up as an error instead of quietly returning everything.
  const periodRaw = url.searchParams.get('period');
  const period: Period | null = periodRaw ? periodMatcher(periodRaw) : null;
  if (periodRaw && !period) {
    return json({ error: 'Unknown period.' }, 400);
  }

  const snapshot = await dishListSnapshot(env, todayOnly ? scope : null, period);
  return cachedJson(snapshot.payload, snapshot.computedAt);
}

/**
 * How many ratings were cast on each day, for the dashboard's volume graph,
 * served from the cached histogram.
 *
 * One rating is one count, so unlike the average-over-time line this is a
 * simple histogram. Days run in the caller's timezone (same reason as
 * `resolveScope`) and the range is filled with zeroes between the first and the
 * last day that has a rating, because the gaps are the point: a spike on a
 * Friday is only readable next to the quiet weekend either side of it.
 *
 * Optionally narrowed to one meal (`period=`) or one category (`category=`,
 * either a station like "Global Fare" or a static section like "Greens").
 */
export async function dailyCounts(request: Request, env: RatingsEnv): Promise<Response> {
  const url = new URL(request.url);
  const scope = resolveScope(request);

  const periodRaw = url.searchParams.get('period');
  const period = periodRaw ? periodMatcher(periodRaw) : null;
  if (periodRaw && !period) {
    return json({ error: 'Unknown period.' }, 400);
  }

  const categoryRaw = url.searchParams.get('category');
  let filter: DailyFilter = { kind: 'all' };
  if (period) {
    filter = { kind: 'period', value: period };
  } else if (categoryRaw) {
    const match = stationMatcher(categoryRaw);
    if (!match) {
      return json({ error: 'Unknown category.' }, 400);
    }
    filter = { kind: 'station', value: match };
  }

  const snapshot = await dailySnapshot(env, scope, filter);
  return cachedJson(snapshot.payload, snapshot.computedAt);
}

export async function handleRatings(
  request: Request,
  env: RatingsEnv
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === 'OPTIONS') return preflight();

  // A first-ever request has no tables yet. Make them before any query, so an
  // empty database answers an empty result instead of a 503. Both calls are
  // remembered per isolate, so a warm isolate pays nothing for them.
  await ensureRatingsSchema(env);
  // Every ratings route reads or writes `person`, so the one rename that makes
  // the vote, the side score and the dish rating share an id runs next here.
  await ensurePersonSchema(env.RATINGS_DB);

  if (path === '/api/ratings') {
    if (method === 'GET') return getRatings(request, env);
    if (method === 'POST') return postRating(request, env);
    if (method === 'DELETE') return deleteRating(request, env);
  }
  if (path === '/api/dishes/catalog' && method === 'POST') {
    return catalogDishes(request, env);
  }
  if (path === '/api/dishes' && method === 'GET') {
    return listDishes(request, env);
  }
  if (path === '/api/ratings/history' && method === 'GET') {
    return ratingHistory(request, env);
  }
  if (path === '/api/ratings/daily' && method === 'GET') {
    return dailyCounts(request, env);
  }
  if (path === '/api/stats' && method === 'GET') {
    return ratingStats(request, env);
  }

  return json({ error: 'Not found.' }, 404);
}
