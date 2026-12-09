// The model's input is the D1 tables and nothing else: `menu_days` (the day's
// line-up), `menu_dishes` (name, station, meal), `dish_ratings`, `side_scores`
// and `votes`.
//
// Every past read is bounded: `...Before(day)` throws if any row it is given is
// on or after that day. A leak is a crash, not a quiet wrong number. The only
// same-day reads are the ones whose name says so (`...On(day)`), and Part B
// never calls them.

export class LeakError extends Error {}

export const SIDES = ['classicKitchen', 'globalFare'];

export const normName = (name) => String(name).trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Did this person eat this side on this day? A side score for the side, or a
 * vote for it, says so. Anything else is a guess, and a guess may not count.
 */
export const ateSide = (eaters, person, side) => eaters.get(String(person))?.has(side) ?? false;

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function assertBefore(rows, bound, table) {
  for (const row of rows) {
    if (!(row.day < bound)) {
      throw new LeakError(`${table} read a row from ${row.day} while scoring ${bound}`);
    }
  }
  return rows;
}

const bounded = assertBefore;

/**
 * @param {object} input
 * @param {Array<{date: string, meals: object}>} input.menu  one entry per menu day
 * @param {Array<{day: string, person: string, dish: string, rating: number}>} input.dishRatings
 * @param {Array<{day: string, person: string, side: string, score: number}>} input.sideScores
 * @param {Array<{day: string, person: string, side: string}>} input.votes
 * @param {Record<string, string>} [input.dishJobs]  dish name -> main/starch/veg/sauce
 */
export function tables({ menu, dishRatings = [], sideScores = [], votes = [], dishJobs = {} }) {
  const dates = [];
  const meals = new Map();
  for (const entry of menu) {
    dates.push(entry.date);
    meals.set(entry.date, entry.meals ?? {});
  }
  dates.sort();

  const ratings = dishRatings.map((r) => ({
    day: r.day,
    person: String(r.person),
    name: normName(r.dish),
    value: Number(r.rating)
  }));
  const scores = sideScores.map((r) => ({
    day: r.day,
    person: String(r.person),
    side: r.side,
    value: Number(r.score)
  }));
  const ballots = votes.map((v) => ({ day: v.day, person: String(v.person), side: v.side }));
  const jobs = new Map(Object.entries(dishJobs).map(([name, job]) => [normName(name), job]));

  /** side -> [dish names] for one meal of one day. The list is the question. */
  function line(day, meal = 'lunch') {
    const menu = meals.get(day);
    if (!menu) return null;
    const out = {};
    for (const [side, names] of Object.entries(menu[meal] ?? {})) {
      if (SIDES.includes(side)) out[side] = names.map(normName);
    }
    return out;
  }

  const sidesCache = new Map();

  /** dish name -> the sides it was on that day, for one meal. */
  function dishSides(day, meal = 'lunch') {
    const key = `${day}|${meal}`;
    const cached = sidesCache.get(key);
    if (cached) return cached;
    const sides = new Map();
    const dayLine = line(day, meal) ?? {};
    for (const [side, names] of Object.entries(dayLine)) {
      for (const name of names) {
        const list = sides.get(name) ?? [];
        list.push(side);
        sides.set(name, list);
      }
    }
    sidesCache.set(key, sides);
    return sides;
  }

  function dishMarksOnADay(day, meal) {
    const sides = dishSides(day, meal);
    return ratings
      .filter((r) => r.day === day)
      .map((r) => ({ ...r, sides: sides.get(r.name) ?? [] }));
  }

  return {
    dates,
    line,
    dishSides,
    dishJobs: jobs,

    // ---------------------------------------------------------------- past only
    dishMarksBefore(day, meal = 'lunch') {
      return bounded(
        ratings.filter((r) => r.day !== day && r.day < day).map((r) => {
          const sides = dishSides(r.day, meal).get(r.name) ?? [];
          return { ...r, sides };
        }),
        day,
        'dish_ratings'
      );
    },
    sideScoreMarksBefore(day) {
      return bounded(scores.filter((r) => r.day < day), day, 'side_scores');
    },
    votesBefore(day) {
      return bounded(ballots.filter((r) => r.day < day), day, 'votes');
    },

    // ------------------------------------------------------------- same-day read
    // The label for the scored day. Part A uses these; Part B must not.
    dishMarksOn(day, meal = 'lunch') {
      return dishMarksOnADay(day, meal);
    },
    sideScoresOn(day) {
      return scores.filter((r) => r.day === day);
    },
    votesOn(day) {
      return ballots.filter((r) => r.day === day);
    },

    /**
     * Who is known to have eaten each side on this day: person -> Set of sides.
     * A side score for a side or a vote for it, from the same person on the same
     * day. This is what lets a dish mark count toward a line score; without it,
     * the mark is about the dish only.
     */
    eatersOn(day) {
      const out = new Map();
      const add = (person, side) => {
        const set = out.get(person) ?? new Set();
        set.add(side);
        out.set(person, set);
      };
      for (const row of scores) if (row.day === day) add(row.person, row.side);
      for (const row of ballots) if (row.day === day) add(row.person, row.side);
      return out;
    },

    counts() {
      return {
        menuDays: dates.length,
        dishRatings: ratings.length,
        sideScores: scores.length,
        votes: ballots.length,
        ratedDays: new Set(ratings.map((r) => r.day)).size
      };
    }
  };
}
