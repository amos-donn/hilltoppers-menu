/**
 * A dish strength table from the star ratings already in D1.
 *
 * There are no head-to-head votes on this site, so the comparisons are made
 * from the stars people give. If one rater scored two dishes, the higher score
 * is a win for that dish; equal scores are a draw. Pairs from the same meal on
 * the same day count more than pairs spread across days, and older ratings
 * count less (a 90-day half-life), because a menu changes and tastes move.
 *
 * The fit is Bradley–Terry (see `bt.ts`). The result is cached in D1, so a page
 * view costs one small read rather than a refit.
 *
 * Weighting, in one place, so it can be read in one go:
 *
 * - PRIOR_K is the prior's strength in raters. The fit shrinks each dish's
 *   strength toward the mean by n/(n+k) (k = PRIOR_K, n = how many people rated
 *   it) and weights each comparison by the confidence of both dishes in it. A
 *   dish with 30 raters keeps almost all of its fitted strength; a dish with 4
 *   loses more than half of it. It is a prior: a popular bad dish does not
 *   climb, because nothing is ever multiplied by its rating count.
 * - The same weight, n/(n+k), is the `weight` column in the table and the weight
 *   of that dish in the lunch score. So a 40-rating dish moves today's number
 *   more than a 2-rating dish, and the column shows by how much.
 *
 * BETA. This is a rough ordering that leans on ratings people gave for other
 * reasons. It is read-only: nothing here changes a rating.
 */

import { json } from './http';
import { fitBradleyTerry, type BtPair } from './bt';
import { LOG_CAP } from './bt';
import { ensureRatingsSchema } from './shared';
import { freshness, pageCacheHeaders, type CacheEnv } from './cache';
import { writeEarlier } from './budget';
import { DEFAULT_OFFSETS } from './snapshots';

export interface LeaderboardEnv {
  RATINGS_DB: D1Database;
}

/**
 * A dish needs this many comparisons before it is shown as ranked — and this
 * many different raters. One person who scored forty dishes produces forty
 * comparisons per dish without a second opinion behind any of them, so the
 * rater count is the honest measure of evidence; the comparison count alone
 * would let one ballot put a dish on top.
 */
export const MIN_COMPARISONS = 5;
export const MIN_RATERS = 3;
/**
 * k in n/(n+k): how many raters a dish needs before the prior stops mattering,
 * used by the fit's shrink, the comparison weighting and the lunch weights.
 *
 * Three is deliberately small. With k = 5 in this data set (most ranked dishes
 * have 4–10 raters) the shrink is strong enough to re-order the table by how
 * many raters a dish has, which is not what this panel is for; 3 keeps the
 * ordering driven by the ratings and still stops a handful of votes from
 * carrying a dish. `/api/leaderboard?k=` recomputes with another value.
 */
export const PRIOR_K = 3;
/** Ratings this recent are counted fully; older ones fade. */
const HALF_LIFE_DAYS = 90;
/** A rater with many ratings would make pairs by the thousand. */
const MAX_RATINGS_PER_RATER = 60;
const MAX_RATINGS = 40000;

const DAY_MS = 24 * 60 * 60 * 1000;

interface RatingRow {
  dish_id: string;
  person: string;
  rating: number;
  updated_at: number;
}

function localDay(ms: number, offset: number): string {
  return new Date(ms - offset * 60_000).toISOString().slice(0, 10);
}

/** A mean log-strength, on the 0–100 scale the dashboard shows. */
function mealToScore(logStrength: number): number {
  return Math.max(0, Math.min(100, Math.round(50 * (1 + logStrength / LOG_CAP))));
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

interface PairBuild {
  pairs: BtPair[];
  dishes: string[];
  raters: number;
  ratings: number;
}

/**
 * Turns one rater's set of scores into comparisons. A rater who scored the same
 * two dishes on the same day at the same meal is the strongest signal there is,
 * so that pair counts double; the same day at another meal counts 1.5.
 */
export function pairsFromRatings(
  ratings: RatingRow[],
  mealOf: (dishId: string, day: string) => string | null,
  now: number,
  offset: number
): PairBuild {
  const byRater = new Map<string, RatingRow[]>();
  for (const row of ratings) {
    const list = byRater.get(row.person);
    if (list) list.push(row);
    else byRater.set(row.person, [row]);
  }

  const pairs: BtPair[] = [];
  const dishes = new Set<string>();

  for (const list of byRater.values()) {
    dishes.add(list[0].dish_id);
    if (list.length < 2) continue;
    // Keep the freshest ratings when a rater has a long history, so one person
    // cannot dominate the fit with a year of scoring.
    const rows = list
      .slice()
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, MAX_RATINGS_PER_RATER);

    for (let i = 0; i < rows.length; i += 1) {
      const left = rows[i];
      dishes.add(left.dish_id);
      const leftDay = localDay(left.updated_at, offset);
      const leftMeal = mealOf(left.dish_id, leftDay);
      for (let j = i + 1; j < rows.length; j += 1) {
        const right = rows[j];
        dishes.add(right.dish_id);
        if (left.dish_id === right.dish_id) continue;

        const rightDay = localDay(right.updated_at, offset);
        const rightMeal = mealOf(right.dish_id, rightDay);
        const sameDay = leftDay === rightDay;
        const sameMeal = sameDay && leftMeal !== null && leftMeal === rightMeal;
        // A rater scored these two at one meal on one day: that is the closest
        // thing here to a head-to-head, so it counts double.
        const context = sameMeal ? 2 : sameDay ? 1.5 : 1;
        // The older of the two ratings sets the age, so a pair half a year old
        // does not masquerade as fresh.
        const ageDays = Math.max(0, (now - Math.min(left.updated_at, right.updated_at)) / DAY_MS);
        const recency = Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
        const weight = context * recency;

        if (Number(left.rating) === Number(right.rating)) {
          // A draw carries half a win to each side; the fit handles that.
          pairs.push({ a: left.dish_id, b: right.dish_id, weight, draw: true });
          continue;
        }
        const a = Number(left.rating) > Number(right.rating) ? left.dish_id : right.dish_id;
        const b = a === left.dish_id ? right.dish_id : left.dish_id;
        pairs.push({ a, b, weight });
      }
    }
  }

  return { pairs, dishes: [...dishes], raters: byRater.size, ratings: ratings.length };
}

interface DishLine {
  id: string;
  name: string;
  strength: number;
  low: number;
  high: number;
  comparisons: number;
  ratings: number;
  /** n/(n+k): the dish's weight in the lunch score, shown in the table. */
  weight: number;
}

/**
 * Builds the whole leaderboard from the ratings table. Pure apart from the
 * database reads, so the tests can drive it against a seeded D1.
 */
export async function buildLeaderboard(
  env: LeaderboardEnv,
  { date, offset, prior = PRIOR_K }: { date: string; offset: number; prior?: number }
): Promise<Record<string, unknown>> {
  const [ratingRows, dishRows, periodRows] = await Promise.all([
    env.RATINGS_DB.prepare(
      'SELECT dish_id, person, rating, updated_at FROM dish_ratings ORDER BY updated_at DESC LIMIT ?'
    )
      .bind(MAX_RATINGS)
      .all<RatingRow>(),
    env.RATINGS_DB.prepare('SELECT id, name FROM dishes').all<{ id: string; name: string }>(),
    env.RATINGS_DB.prepare('SELECT dish_id, period, day FROM dish_periods').all<{
      dish_id: string;
      period: string;
      day: string;
    }>()
  ]);

  const names = new Map<string, string>();
  for (const row of dishRows.results ?? []) names.set(row.id, row.name);

  const mealsByDishDay = new Map<string, string[]>();
  const days = new Set<string>();
  for (const row of periodRows.results ?? []) {
    const key = `${row.dish_id}\u0000${row.day}`;
    const list = mealsByDishDay.get(key);
    if (list) list.push(row.period);
    else mealsByDishDay.set(key, [row.period]);
    days.add(row.day);
  }
  const mealOf = (dishId: string, day: string): string | null => {
    const list = mealsByDishDay.get(`${dishId}\u0000${day}`);
    return list && list.length ? list[0] : null;
  };

  const ratings = ratingRows.results ?? [];
  // One row per dish per rater, so this is also the number of ratings.
  const ratingsPerDish = new Map<string, number>();
  for (const row of ratings) {
    ratingsPerDish.set(row.dish_id, (ratingsPerDish.get(row.dish_id) ?? 0) + 1);
  }

  // Different people behind a dish. A comparison count alone is not evidence:
  // one ballot can supply a hundred of them. This count is the fit's evidence,
  // the table's `weight` column and the lunch weights — one number, one place.
  const ratersPerDish = new Map<string, Set<string>>();
  for (const row of ratings) {
    const set = ratersPerDish.get(row.dish_id) ?? new Set<string>();
    set.add(row.person);
    ratersPerDish.set(row.dish_id, set);
  }
  const evidence = new Map<string, number>();
  for (const [id, set] of ratersPerDish) evidence.set(id, set.size);

  const build = pairsFromRatings(ratings, mealOf, Date.now(), offset);
  const fit = fitBradleyTerry(build.dishes, build.pairs, { evidence, prior });

  const lines: DishLine[] = build.dishes.map((id) => {
    const dish = fit.dishes[id];
    return {
      id,
      name: names.get(id) ?? id,
      strength: dish.strength,
      low: dish.low,
      high: dish.high,
      comparisons: dish.comparisons,
      ratings: ratersPerDish.get(id)?.size ?? 0,
      weight: dish.confidence
    };
  });

  const enough = (line: DishLine) =>
    line.comparisons >= MIN_COMPARISONS && line.ratings >= MIN_RATERS;
  // Ordered by the bottom of the interval, not the middle of it. A dish known
  // from three ratings can have a flattering point estimate and a range that
  // reaches down to nothing; putting it first would be the exact thing this
  // panel promises not to do. The strength column still shows the estimate.
  const ranked = lines
    .filter(enough)
    .sort((a, b) => b.low - a.low || b.strength - a.strength);
  const hidden = lines.filter((line) => !enough(line));

  const round = (value: number, places = 2) => {
    if (!Number.isFinite(value)) return null;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
  };

  const top = ranked[0] ?? null;
  const medianLine = ranked.length ? ranked[Math.floor(ranked.length / 2)] : null;
  // The page should not claim an order it cannot support. The best dish has to
  // sit clear of the middle of the table, and it has to be a real measurement:
  // if it is at the strength cap its true strength is somewhere above there,
  // which is not an ordering anyone should read as settled.
  const capped = Boolean(top && top.strength > (Math.E ** LOG_CAP) * 0.999);
  const separated = Boolean(
    top && medianLine && ranked.length >= 3 && !capped && top.low > medianLine.high
  );

      // "Is today's lunch better than usual": the weighted mean log-strength of
    // the dishes served at lunch that day, against the median lunch. Only dishes
    // with enough evidence behind them count, and each counts by n/(n+k), so a
    // 40-rating dish moves the day more than a 2-rating one.
    const mealScore = (day: string, period: string) => {
      const served = [...mealsByDishDay.entries()]
        .filter(([key]) => key.endsWith(`\u0000${day}`))
        .filter(([, periods]) => periods.includes(period))
        .map(([key]) => key.split('\u0000')[0])
        .filter((id) => {
          const dish = fit.dishes[id];
          return dish && dish.comparisons >= MIN_COMPARISONS &&
            (ratersPerDish.get(id)?.size ?? 0) >= MIN_RATERS;
        })
        .map((id) => fit.dishes[id]);
      if (served.length < 2) return null;
      const total = served.reduce((sum, dish) => sum + dish.confidence, 0);
      if (!(total > 0)) return null;
      return served.reduce((sum, dish) => sum + dish.confidence * dish.logStrength, 0) / total;
    };

  const allDays = [...days].sort();
  const pastMeals: number[] = [];
  for (const day of allDays) {
    const score = mealScore(day, 'lunch');
    if (score !== null) pastMeals.push(score);
  }
  const todayScore = mealScore(date, 'lunch');
  const pastMedian = median(pastMeals);
  const todayLunch =
    todayScore !== null && pastMedian !== null
      ? (() => {
          // A 0–100 reading of a log-strength: 50 is an average dish and 100 is
          // the strength cap. People read a lunch score, not a log-odds, and the
          // scale has to be the same every day for the comparison to mean
          // anything.
          const score = mealToScore(todayScore);
          const average = mealToScore(pastMedian);
          return {
            date,
            period: 'lunch',
            dishes: [...mealsByDishDay.entries()]
              .filter(([key]) => key.endsWith(`\u0000${date}`))
              .filter(([, periods]) => periods.includes('lunch'))
              .map(([key]) => key.split('\u0000')[0])
              .filter((id) => {
                const dish = fit.dishes[id];
                return dish && dish.comparisons >= MIN_COMPARISONS &&
                  (ratersPerDish.get(id)?.size ?? 0) >= MIN_RATERS;
              }).length,
            score,
            average,
            // The gap is on the score, not on the log-strength: a percentage of
            // a log-odds number means nothing to a reader.
            percent: average > 0 ? Math.round(((score - average) / average) * 1000) / 10 : null,
            days: pastMeals.length
          };
        })()
      : null;

  return {
    beta: true,
    model: 'Bradley–Terry on star-rating pairs, shrunk toward the mean by n/(n+k)',
    halfLifeDays: HALF_LIFE_DAYS,
    minComparisons: MIN_COMPARISONS,
    minRaters: MIN_RATERS,
    priorK: prior,
    totals: {
      ratings: build.ratings,
      raters: build.raters,
      dishes: build.dishes.length,
      comparisons: Math.round(fit.comparisons),
      weight: round(fit.weight, 1),
      ranked: ranked.length,
      hidden: hidden.length,
      converged: fit.converged,
      iterations: fit.iterations
    },
    separated,
    dishes: ranked.map((line, index) => ({
      rank: index + 1,
      id: line.id,
      name: line.name,
      strength: round(line.strength),
      low: round(line.low),
      high: round(line.high),
      comparisons: line.comparisons,
      ratings: line.ratings,
      // n/(n+k): how much this dish counts in the lunch score, and why.
      weight: round(line.weight, 2)
    })),
    hiddenDishes: hidden
      .sort((a, b) => b.comparisons - a.comparisons)
      .slice(0, 8)
      .map((line) => ({ name: line.name, comparisons: line.comparisons, ratings: line.ratings })),
    todayLunch
  };
}

/**
 * The cached fit. A view reads one row; the cron rebuilds it at the fixed
 * times, so a page view never pays for the fit or for a ratings count.
 */
export async function getLeaderboard(request: Request, env: LeaderboardEnv): Promise<Response> {
  const url = new URL(request.url);
  const rawDate = url.searchParams.get('date');
  const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
  const rawOffset = Number(url.searchParams.get('offset'));
  const offset = Number.isFinite(rawOffset) ? Math.max(-840, Math.min(840, rawOffset)) : 0;
  const day = date ?? localDay(Date.now(), offset);
  // A tuning knob for checking the prior, not a page control: k in n/(n+k).
  const rawK = Number(url.searchParams.get('k'));
  const prior = Number.isFinite(rawK) && rawK > 0 ? Math.min(50, Math.max(0.5, rawK)) : PRIOR_K;

  // A first-ever request has no tables yet: make every table the fit reads, so
  // an empty database gives an empty board instead of a 503.
  await ensureRatingsSchema(env);

  // The day and offset are part of the key: the meal line is about that day.
  // Bump the version when the model changes, so a cached fit from the old
  // rules is never served under the new ones.
  const key = boardKey(prior, day, offset);
  // One row, whatever the number of ratings. The fit used to be rebuilt on a
  // view whenever a rating had landed, which meant a page load could pay for a
  // full read; now the cron owns that and the reply says how old it is.
  const cached = await env.RATINGS_DB.prepare(
    'SELECT payload, computed_at FROM leaderboard_cache WHERE key = ?'
  )
    .bind(key)
    .first<{ payload: string; computed_at: number }>();

  if (cached) {
    const computedAt = Number(cached.computed_at) || 0;
    return json(
      {
        ...(JSON.parse(cached.payload) as object),
        cached: true,
        computedAt: new Date(computedAt).toISOString(),
        ...freshness(computedAt)
      },
      200,
      pageCacheHeaders()
    );
  }

  // A key the cron has not built yet: the first view of a day, or a check with
  // another prior. Built once here, then read like any other row.
  const built = await rebuildLeaderboard(env, { date: day, offset, prior });
  return json(
    {
      ...built.payload,
      cached: false,
      computedAt: new Date(built.computedAt).toISOString(),
      ...freshness(built.computedAt)
    },
    200,
    pageCacheHeaders()
  );
}

function boardKey(prior: number, day: string, offset: number): string {
  return `v8:${prior}:${day}:${offset}`;
}

/** Builds one fit and stores it. Exported for the tests and the cron. */
export async function rebuildLeaderboard(
  env: LeaderboardEnv,
  { date, offset, prior = PRIOR_K }: { date: string; offset: number; prior?: number }
): Promise<{ payload: Record<string, unknown>; computedAt: number }> {
  // One timestamp for the row and the reply, so a later cached read reports the
  // same moment this fit was made.
  const computedAt = Date.now();
  const payload = await buildLeaderboard(env, { date, offset, prior });
  await env.RATINGS_DB.prepare(
    `INSERT INTO leaderboard_cache (key, payload, computed_at, ratings) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       payload = excluded.payload,
       computed_at = excluded.computed_at`
  )
    .bind(boardKey(prior, date, offset), JSON.stringify(payload), computedAt, 0)
    .run();
  return { payload, computedAt };
}

/**
 * Rebuilds the fit for the days the dashboard is looking at: the school day at
 * the two offsets Vermont uses. Called by the cron at the fixed times, not by a
 * request, so a page view costs one row.
 */
export async function refreshLeaderboards(env: CacheEnv, now: number = Date.now()): Promise<number> {
  await ensureRatingsSchema(env);
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  let built = 0;
  // Today's board also goes into the gap-day bundle, so a page can still open
  // the strength table on a day the database's rows are nearly spent.
  const boards: Record<string, Record<string, unknown>> = {};
  for (const date of [today, yesterday]) {
    for (const offset of DEFAULT_OFFSETS) {
      const board = await rebuildLeaderboard(env, { date, offset });
      if (date === today) boards[String(offset)] = board.payload;
      built += 1;
    }
  }
  await writeEarlier(env, { leaderboard: boards }, now);
  return built;
}
