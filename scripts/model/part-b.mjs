// Part B: the food-only model. It reads the menu and the dish marks before the
// day it scores, and nothing else. No vote, no side score, no line score, no
// count, no same-day row. `predictDay` never calls a `...On(day)` reader, and
// the `...Before(day)` readers throw if they are handed a row from `day`.
//
// It uses the centring rule from centring.mjs, exactly as Part A does.

import { fitLevels, CENTRING_K } from './centring.mjs';
import { eloFor, band, clamp01, mean } from './part-a.mjs';

/** The numbers the spec left open for the dish belief. */
export const DISH_MODEL = Object.freeze({
  start: 0.5, // a dish no one has rated sits at the middle
  k0: 0.25, // the largest step one day can make
  halfAt: 10, // a dish's step halves at ten marks
  decayDays: 90, // old evidence fades, but slowly
  standingScale: 1, // a standing of one mark maps to 0.73
  jobK: 5,
  pairK: 5 // the spec's n / (n + 5) for a pair
});

const logistic = (x) => 1 / (1 + Math.exp(-x));

/**
 * Fit the dish belief on every menu day before `day`, then score `day`'s line.
 * `baseline` is Part A's running mean and spread, so both halves land on the
 * same Elo scale and the gap between them is in points.
 */
export function predictDay(tables, day, { meal = 'lunch', baseline = { mean: 0.5, spread: 1 } } = {}) {
  const line = tables.line(day, meal);
  if (!line) return null;

  // Everything below is read with `day < bound`, by construction.
  const marks = tables.dishMarksBefore(day, meal).filter((m) => m.sides.length);
  const levels = fitLevels(
    marks.map((m) => ({ person: m.person, value: m.value, sides: m.sides })),
    { k: CENTRING_K }
  );

  const usable = marks
    .map((m) => ({ ...m, ...levels.adjust({ person: m.person, value: m.value, sides: m.sides }) }))
    .filter((m) => m.separates);

  const belief = new Map(); // dish -> { value, n, lastDay }
  const pairs = new Map(); // "a|b" -> { sum, n }
  const jobs = new Map(); // job -> { sum, n }

  const days = [...new Set(usable.map((m) => m.day))].sort();
  for (const date of days) {
    const todays = usable.filter((m) => m.day === date);
    const dayLevel = mean(todays.map((m) => m.adjusted));

    // A dish's standing is its own plate that day: the residual after the day's
    // level, minus what the rest of that line did.
    const standing = new Map(); // `${side}|${dish}` -> number
    const dishResidual = new Map(); // dish -> residual, averaged over its sides
    for (const side of new Set(todays.flatMap((m) => m.sides))) {
      const onSide = todays.filter((m) => m.sides.includes(side));
      const byDish = new Map();
      for (const mark of onSide) {
        const entry = byDish.get(mark.name) ?? [];
        entry.push(mark.adjusted);
        byDish.set(mark.name, entry);
      }
      const residuals = new Map([...byDish].map(([name, values]) => [name, mean(values) - dayLevel]));
      for (const [name, residual] of residuals) {
        const others = [...residuals].filter(([other]) => other !== name).map(([, value]) => value);
        standing.set(`${side}|${name}`, others.length ? residual - mean(others) : 0);
      }
    }
    for (const [key, value] of standing) {
      const [, dish] = key.split('|');
      const entry = dishResidual.get(dish) ?? [];
      entry.push(value);
      dishResidual.set(dish, entry);
    }

    // Dish numbers: Elo, updated, never replaced.
    for (const [dish, values] of dishResidual) {
      const current = belief.get(dish) ?? { value: DISH_MODEL.start, n: 0, lastDay: null };
      if (current.lastDay && current.lastDay !== date) {
        const gap = (Date.parse(date) - Date.parse(current.lastDay)) / 86400000;
        current.value = 0.5 + (current.value - 0.5) * Math.exp(-gap / DISH_MODEL.decayDays);
      }
      const result = logistic(mean(values) / DISH_MODEL.standingScale);
      const step = DISH_MODEL.k0 * (DISH_MODEL.halfAt / (current.n + DISH_MODEL.halfAt));
      belief.set(dish, {
        value: current.value + step * (result - current.value),
        n: current.n + 1,
        lastDay: date
      });
    }

    // Pairs: one person who rated two dishes on the same line judged the pair.
    for (const side of new Set(todays.flatMap((m) => m.sides))) {
      const onSide = todays.filter((m) => m.sides.includes(side));
      for (const person of new Set(onSide.map((m) => m.person))) {
        const names = [...new Set(onSide.filter((m) => m.person === person).map((m) => m.name))].sort();
        for (let i = 0; i < names.length; i++) {
          for (let j = i + 1; j < names.length; j++) {
            const key = `${names[i]}|${names[j]}`;
            const a = standing.get(`${side}|${names[i]}`) ?? 0;
            const b = standing.get(`${side}|${names[j]}`) ?? 0;
            const entry = pairs.get(key) ?? { sum: 0, n: 0 };
            entry.sum += logistic(mean([a, b]) / DISH_MODEL.standingScale) - 0.5;
            entry.n += 1;
            pairs.set(key, entry);
          }
        }
      }
    }

    // Jobs, when a dish has a tag.
    for (const [dish, values] of dishResidual) {
      const job = tables.dishJobs.get(dish);
      if (!job) continue;
      const entry = jobs.get(job) ?? { sum: 0, n: 0 };
      entry.sum += mean(values);
      entry.n += 1;
      jobs.set(job, entry);
    }
  }

  // A belief about this line against the other, from earlier days only, built
  // from the dish marks — never from a side score, a vote or a line score. It
  // has a mean of zero, so it cannot absorb a side's general level. Two sides
  // that have not met get zero.
  const meetings = new Map(); // side -> [differences]
  for (const date of days) {
    const onDay = usable.filter((m) => m.day === date);
    const sideMeans = new Map();
    for (const side of new Set(onDay.flatMap((m) => m.sides))) {
      sideMeans.set(side, mean(onDay.filter((m) => m.sides.includes(side)).map((m) => m.adjusted)));
    }
    if (sideMeans.size !== 2) continue;
    const [[sideA, valueA], [sideB, valueB]] = [...sideMeans];
    const add = (side, difference) => meetings.set(side, [...(meetings.get(side) ?? []), difference]);
    add(sideA, (valueA - valueB) / 4);
    add(sideB, (valueB - valueA) / 4);
  }
  const headToHead = new Map(
    Object.keys(line).map((side) => {
      const list = meetings.get(side) ?? [];
      return [side, list.length ? mean(list) / 2 : 0];
    })
  );

  // The Elo scale. Part A's running mean and spread are a scale, not an input:
  // the same number for both sides, so it cannot move a gap between them.
  const running = baseline;

  const sides = {};
  for (const side of Object.keys(line)) {
    const names = line[side] ?? [];
    const known = names.filter((name) => belief.has(name));
    const dishMean = known.length
      ? mean(known.map((name) => belief.get(name).value - 0.5)) + 0.5
      : null;

    const jobValues = names
      .map((name) => ({ job: tables.dishJobs.get(name), name }))
      .filter((entry) => entry.job && jobs.has(entry.job));
    const jobTerm = jobValues.length
      ? mean(
          jobValues.map(({ job }) => {
            const entry = jobs.get(job);
            return (entry.sum / entry.n) * (entry.n / (entry.n + DISH_MODEL.jobK)) / 4;
          })
        )
      : 0;

    const pairKeys = [];
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        pairKeys.push([names[i], names[j]].sort().join('|'));
      }
    }
    const pairValues = pairKeys.filter((key) => pairs.has(key));
    const pairTerm = pairValues.length
      ? mean(
          pairValues.map((key) => {
            const entry = pairs.get(key);
            return (entry.sum / entry.n) * (entry.n / (entry.n + DISH_MODEL.pairK));
          })
        )
      : 0;

    const value = clamp01(
      DISH_MODEL.start +
        (dishMean === null ? 0 : dishMean - 0.5) +
        jobTerm +
        pairTerm +
        (headToHead.get(side) ?? 0)
    );

    sides[side] = {
      side,
      value,
      elo: eloFor(value, running),
      n: known.length,
      band: band(known.length),
      terms: {
        grandMean: DISH_MODEL.start,
        dishMean,
        jobs: jobTerm,
        pairs: pairTerm,
        headToHead: headToHead.get(side) ?? 0
      },
      dishes: names.map((name) => {
        const entry = belief.get(name);
        return {
          name,
          value: entry ? entry.value : null,
          n: entry ? entry.n : 0,
          elo: entry ? eloFor(entry.value, running) : null
        };
      })
    };
  }

  return {
    day,
    meal,
    sides,
    baseline: running,
    fitted: {
      dishes: belief.size,
      pairs: pairs.size,
      jobs: jobs.size,
      people: levels.people,
      separable: levels.separable,
      marks: usable.length,
      read: 'menu_days and dish_ratings from days before this one, and nothing else'
    }
  };
}
