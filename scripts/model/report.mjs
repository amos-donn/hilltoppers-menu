// Run the model on the data in the repo and print what it gives.
//
//   node scripts/model/report.mjs                  all days, the three checks
//   node scripts/model/report.mjs --day 2026-12-08 one day, with every term
//
// Nothing here is served. It is a script, not an endpoint.

import { tables, normName, ateSide } from './tables.mjs';
import { readMenu, readSnapshot } from './data.mjs';
import { LINE_SCORE_WEIGHTS, MIN_SIDE_SCORES, runAll } from './part-a.mjs';
import { predictDay } from './part-b.mjs';

const args = process.argv.slice(2);
const dayArg = args.includes('--day') ? args[args.indexOf('--day') + 1] : null;

function without(key) {
  const rest = Object.entries(LINE_SCORE_WEIGHTS).filter(([name]) => name !== key);
  const total = rest.reduce((sum, [, weight]) => sum + weight, 0);
  const out = Object.fromEntries(Object.keys(LINE_SCORE_WEIGHTS).map((name) => [name, 0]));
  for (const [name, weight] of rest) out[name] = weight / total;
  return out;
}

const CHECKS = [
  { name: 'full Part A', weights: { ...LINE_SCORE_WEIGHTS } },
  { name: 'Part A without the vote share', weights: without('voteShare') },
  { name: 'Part A without the dish rating', weights: without('dishRating') }
];

const HELD_OUT = 5;
const MIN_HELD_OUT = 20; // the spec's floor for a reported gap

const num = (x, places = 3) => (x === null || x === undefined ? '-' : Number(x).toFixed(places));

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (cells) => cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ');
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

function main() {
  const snapshot = readSnapshot();
  const ratedDay = snapshot.dishRatings.map((r) => r.day).sort().at(-1) ?? null;
  // The archive runs past the last day anyone marked. Stop the run there: a day
  // with no marks is not a day the model can score.
  const menu = readMenu().filter((entry) => !ratedDay || entry.date <= ratedDay);
  const t = tables({ menu, ...snapshot });
  const counts = t.counts();

  const onLunchLine = snapshot.dishRatings.filter((r) =>
    (t.dishSides(r.day, 'lunch').get(normName(r.dish)) ?? []).length
  ).length;

  // A mark may enter a line score only when the same person, that day, gave a
  // side score or a vote for the side the dish was on.
  const eatersByDay = new Map();
  const knownEater = snapshot.dishRatings.filter((r) => {
    const sides = t.dishSides(r.day, 'lunch').get(normName(r.dish)) ?? [];
    if (!eatersByDay.has(r.day)) eatersByDay.set(r.day, t.eatersOn(r.day));
    const eaters = eatersByDay.get(r.day);
    return sides.some((side) => ateSide(eaters, r.person, side));
  }).length;

  console.log(`snapshot captured ${snapshot.captured}`);
  console.log(
    `menu days ${counts.menuDays}   dish marks ${counts.dishRatings} on ${counts.ratedDays} days ` +
      `(${onLunchLine} on a lunch line, ${knownEater} from a known eater)   ` +
      `side scores ${counts.sideScores}   votes ${counts.votes}`
  );
  console.log('');

  const full = runAll(t, { weights: LINE_SCORE_WEIGHTS });
  const published = full.filter((d) => Object.values(d.sides).every((s) => s.published));
  const sideScoreTotal = full.reduce(
    (sum, d) => sum + Object.values(d.sides).reduce((s, x) => s + x.n, 0),
    0
  );
  console.log(
    `Part A days scored ${full.length}   days with a label that may be published (>= ${MIN_SIDE_SCORES} side scores) ` +
      `${published.length}   side scores behind a label ${sideScoreTotal}`
  );
  for (const day of full.slice(-3)) {
    console.log(
      `  ${day.day}  ` +
        Object.values(day.sides)
          .map(
            (s) =>
              `${s.side} ${s.published ? s.elo : 'not ready'} (n ${s.n}, band ${s.band.n}, ` +
              `half width ${num(s.band.halfWidth, 0)})`
          )
          .join('   ')
    );
  }
  console.log('');

  // The three checks. A gap is the mean distance, in Elo points, between Part A
  // and Part B on the held-out days. Lower is better.
  const heldOutDays = published.slice(-HELD_OUT).map((d) => d.day);
  const rows = [];

  for (const check of CHECKS) {
    const days = runAll(t, { weights: check.weights });
    const held = days.filter((d) => heldOutDays.includes(d.day));
    const gaps = [];
    for (const day of held) {
      const model = predictDay(t, day.day, { baseline: day.baseline });
      for (const [side, label] of Object.entries(day.sides)) {
        const fitted = model.sides[side];
        if (!fitted) continue;
        gaps.push(Math.abs(label.elo - fitted.elo));
      }
    }
    const ready = held.length >= MIN_HELD_OUT && sideScoreTotal >= MIN_SIDE_SCORES;
    rows.push([
      check.name,
      Object.values(check.weights).map((w) => num(w, 2)).join(' / '),
      held.length,
      gaps.length,
      ready && gaps.length ? num(gaps.reduce((a, b) => a + b, 0) / gaps.length, 0) : 'not ready',
      ready ? '' : `needs ${MIN_SIDE_SCORES} side scores and ${MIN_HELD_OUT} held-out days`
    ]);
  }

  console.log('the three checks (gap in Elo points between Part A and Part B):');
  console.log(table(['check', 'weights', 'days', 'pairs', 'gap', 'status'], rows));
  console.log('');

  // Part B on its own: the dish numbers, which are the one thing the dish
  // ratings alone can support.
  let last = null;
  let model = null;
  let dishes = new Map();
  for (const date of [...t.dates].reverse()) {
    const candidate = predictDay(t, date, { baseline: { mean: 0.5, spread: 1 } });
    const known = new Map();
    for (const side of Object.values(candidate.sides)) {
      for (const dish of side.dishes) if (dish.value !== null) known.set(dish.name, dish);
    }
    if (known.size) {
      last = date;
      model = candidate;
      dishes = known;
      break;
    }
  }
  if (!last) {
    console.log('Part B has no dish with a mark on any line, so it has nothing to say.');
    return;
  }
  const ranked = [...dishes.values()]
    .sort((a, b) => Math.abs(b.value - 0.5) - Math.abs(a.value - 0.5) || b.n - a.n)
    .slice(0, 8);
  console.log(
    `Part B on the menu of ${last}: ${model.fitted.marks} marks, ${model.fitted.dishes} dishes, ` +
      `${model.fitted.pairs} pairs, ${model.fitted.jobs} jobs, ${model.fitted.separable} separable people`
  );
  console.log(table(['dish', 'belief 0..1', 'marks'], ranked.map((d) => [d.name, num(d.value), d.n])));
  console.log('');

  if (!dayArg) return;
  const day = full.find((d) => d.day === dayArg);
  if (!day) {
    console.log(`${dayArg} is not a menu day in the archive.`);
    return;
  }
  const fitted = predictDay(t, dayArg, { baseline: day.baseline });
  for (const [side, entry] of Object.entries(day.sides)) {
    const { sideScore, dishRating, agreement, voteShare } = entry.terms;
    console.log(`${dayArg} ${side}: ${entry.published ? entry.elo : 'not ready'} (band n ${entry.n})`);
    console.log(
      table(
        ['term', 'raw', '0..1', 'n', 'shrunk', 'weight', 'share'],
        [
          ['side score', num(sideScore.raw), num(sideScore.value01), sideScore.n, num(sideScore.weight), '0.58', num(sideScore.contribution)],
          [
            'dish rating',
            num(dishRating.raw),
            num(dishRating.value01),
            `${dishRating.n} (${dishRating.unattributed} no side)`,
            num(dishRating.weight),
            '0.30',
            num(dishRating.contribution)
          ],
          ['vote share', num(voteShare.share), num(voteShare.value01), voteShare.n, num(voteShare.weight), '0.04', num(voteShare.contribution)],
          ['agreement (penalty)', num(agreement.raw), num(agreement.value01), agreement.n, num(agreement.weight), '0.08', `-${num(agreement.penalty)}`]
        ]
      )
    );
    console.log(`  value ${num(entry.value)} -> Elo ${entry.elo}; Part B ${fitted.sides[side]?.elo ?? '-'}`);
    const dishRows = entry.dishes.filter((d) => d.n > 0);
    if (dishRows.length) {
      console.log(
        table(
          ['dish on the line', 'marks', 'adjusted mean', '0..1', 'Part B belief', 'marks'],
          dishRows.map((d) => [d.name, d.n, num(d.adjustedMean, 2), num(d.value01), num(d.model?.value), d.model?.n ?? 0])
        )
      );
    }
    console.log('');
  }
}

main();
