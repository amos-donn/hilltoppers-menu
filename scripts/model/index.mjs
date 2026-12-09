// One entry point. `score(tables, day)` returns, for each side and each dish on
// it, the score, the published band and the terms that made it — both halves,
// side by side.

import { scoreDay } from './part-a.mjs';
import { predictDay } from './part-b.mjs';

export function score(tables, day, options = {}) {
  const label = scoreDay(tables, day, options);
  if (!label) return null;
  const model = predictDay(tables, day, { ...options, baseline: label.baseline });

  const sides = {};
  for (const [side, entry] of Object.entries(label.sides)) {
    const fitted = model?.sides?.[side];
    sides[side] = {
      side,
      score: entry.elo,
      band: entry.band,
      n: entry.n,
      published: entry.published,
      value: entry.value,
      terms: entry.terms,
      level: label.levels,
      dishBeliefs: fitted?.terms ?? null,
      dishes: entry.dishes.map((dish) => {
        const belief = fitted?.dishes.find((d) => d.name === dish.name) ?? null;
        return {
          ...dish,
          model: belief ? { elo: belief.elo, value: belief.value, n: belief.n } : null
        };
      })
    };
  }
  return { day, meal: label.meal, baseline: label.baseline, sides };
}
