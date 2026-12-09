// Part A: the line score. One number per side per day.
//
// A day's own marks are the label, so they are read here. Everything the label
// is compared against — the person levels, the running baseline, the published
// band — is fitted on days before `d`, so Part A and Part B meet at the same
// information boundary. See `fitLevels` in centring.mjs.

import { fitLevels, CENTRING_K } from './centring.mjs';
import { ateSide } from './tables.mjs';

/** The weights, in one constant. They sum to 1.00. */
export const LINE_SCORE_WEIGHTS = Object.freeze({
  sideScore: 0.58,
  dishRating: 0.30,
  agreement: 0.08, // a penalty: it is subtracted, never added
  voteShare: 0.04
});

/** One `k` per signal. The centring rule's `k` is separate and is not here. */
export const SIGNAL_K = Object.freeze({
  sideScore: 5,
  dishRating: 10,
  voteShare: 8,
  agreement: 5
});

/** The widest spread a 1..5 mark can have, so the agreement term lands in 0..1. */
export const AGREEMENT_SCALE = 2;

/** One standard deviation on the Elo scale. The band is 1 sd over sqrt(n). */
export const ELO_POINTS_PER_SD = 200;

/** The sample floor: no line score is published from fewer side scores. */
export const MIN_SIDE_SCORES = 20;

export const EL0 = 1500;
export const ELO_CLAMP = Object.freeze({ low: 1200, high: 1800, z: 1.5 });

export const clamp = (x, low, high) => Math.min(high, Math.max(low, x));
export const clamp01 = (x) => clamp(x, 0, 1);
export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
export const spread = (xs) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length);
};

/** A 1..5 mark on the 0..1 scale. */
export const unit = (mark) => clamp01((mark - 1) / 4);

/** The published band: the count, and how wide it is drawn. More evidence, narrower. */
export function band(n) {
  return {
    n,
    halfWidth: n > 0 ? Math.min(ELO_POINTS_PER_SD, ELO_POINTS_PER_SD / Math.sqrt(n)) : ELO_POINTS_PER_SD
  };
}

/** The shrink of a signal: n / (n + k). Its own k. */
export const shrink = (n, k) => (n > 0 ? n / (n + k) : 0);

/**
 * The dish marks that may count toward a side's line score.
 *
 * A dish on a line is open to anyone who taps it, so a mark on it says how the
 * dish looks, not which line ate better. A mark counts here only when the same
 * person, on the same day, is known to have eaten this side: they gave a side
 * score for it, or their vote was for it. Every other mark is dropped from the
 * side term and still reaches the dish's own belief and Part B.
 *
 * One side's term is built from this function's output and nothing else, so a
 * mark with no known side cannot reach it.
 */
export function dishMarksForSide(marks, eaters, side) {
  return marks.filter(
    (m) => m.separates && m.sides.includes(side) && ateSide(eaters, m.person, side)
  );
}

/**
 * Weigh one day without mapping it to Elo. The value is on the 0..1 scale.
 *
 * The shrink is applied to a signal's distance from the day's centre: a signal
 * with `n` marks behind it keeps `n / (n + k)` of that distance and the rest is
 * the centre of the other signals. A loud signal with three people behind it is
 * held near the rest; a signal with plenty of evidence keeps its own level.
 * Signals that agree never move: the centre is their own level, so any `n`
 * leaves the value where it was. What a line can say is also limited to the
 * weight of the signals that are present — a line with no side scores cannot
 * reach the ends of the scale.
 */
export function weighDay(tables, day, { meal = 'lunch', weights = LINE_SCORE_WEIGHTS } = {}) {
  const line = tables.line(day, meal);
  if (!line) return null;

  // Levels come from marks of earlier days only.
  const sideLevels = fitLevels(
    tables.sideScoreMarksBefore(day).map((m) => ({ person: m.person, value: m.value, sides: [m.side] })),
    { k: CENTRING_K }
  );
  const dishLevels = fitLevels(
    tables.dishMarksBefore(day, meal).map((m) => ({ person: m.person, value: m.value, sides: m.sides })),
    { k: CENTRING_K }
  );

  const sideMarks = tables.sideScoresOn(day).map((m) => ({
    ...m,
    ...sideLevels.adjust({ person: m.person, value: m.value, sides: [m.side] })
  }));
  const dishMarks = tables
    .dishMarksOn(day, meal)
    .filter((m) => m.sides.length)
    .map((m) => ({
      ...m,
      ...dishLevels.adjust({ person: m.person, value: m.value, sides: m.sides })
    }));
  const ballot = tables.votesOn(day);
  // Who is known to have eaten which side today. The dish term needs this.
  const eaters = tables.eatersOn(day);

  const sides = {};
  for (const side of Object.keys(line)) {
    // ---------------------------------------------------------- mean side score
    const mine = sideMarks.filter((m) => m.side === side && m.separates);
    const sideScore = {
      raw: mine.length ? mean(mine.map((m) => m.adjusted)) : null,
      n: mine.length,
      from: sideMarks.filter((m) => m.side === side).length
    };
    sideScore.value01 = sideScore.raw === null ? null : unit(sideScore.raw);
    sideScore.weight = shrink(sideScore.n, SIGNAL_K.sideScore);

    // -------------------------------------------------- mean adjusted dish mark
    // Known eaters only: a mark from someone whose side we do not know says
    // what the dish looks like, not how the meal went. See `dishMarksForSide`.
    const onSide = dishMarks.filter((m) => m.sides.includes(side) && m.separates);
    const dishRows = dishMarksForSide(dishMarks, eaters, side);
    const dishRating = {
      raw: dishRows.length ? mean(dishRows.map((m) => m.adjusted)) : null,
      n: dishRows.length,
      from: onSide.length,
      unattributed: onSide.length - dishRows.length
    };
    dishRating.value01 = dishRating.raw === null ? null : unit(dishRating.raw);
    dishRating.weight = shrink(dishRating.n, SIGNAL_K.dishRating);

    // ------------------------------------------------------------- vote share
    const totalVotes = ballot.length;
    const sideVotes = ballot.filter((v) => v.side === side).length;
    const voteShare = {
      share: totalVotes ? sideVotes / totalVotes : null,
      n: totalVotes,
      votes: sideVotes
    };
    voteShare.value01 = voteShare.share;
    voteShare.weight = shrink(voteShare.n, SIGNAL_K.voteShare);

    // ----------------------------------------------------- agreement (penalty)
    const scores = mine.map((m) => m.adjusted);
    const agreement = {
      raw: spread(scores),
      n: mine.length
    };
    agreement.value01 = clamp01(agreement.raw / AGREEMENT_SCALE);
    agreement.weight = shrink(agreement.n, SIGNAL_K.agreement);

    // ------------------------------------------------------------- the sum
    const parts = [
      ['sideScore', sideScore, weights.sideScore],
      ['dishRating', dishRating, weights.dishRating],
      ['voteShare', voteShare, weights.voteShare]
    ];
    const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
    const present = parts.filter(([, part, weight]) => part.value01 !== null && weight > 0);
    const presentWeight = present.reduce((sum, [, , weight]) => sum + weight, 0);
    const centre = presentWeight
      ? present.reduce((sum, [, part, weight]) => sum + weight * (part.value01 - 0.5), 0) / presentWeight
      : 0;

    let weighted = 0;
    for (const [, part, weight] of parts) {
      part.evidence = 0;
      part.contribution = 0;
      if (part.value01 === null || weight <= 0) continue;
      part.evidence = weight * part.weight;
      const share = weight * (centre + part.weight * (part.value01 - 0.5 - centre));
      weighted += share;
      part.contribution = total > 0 ? share / total : 0;
    }
    const middled = 0.5 + weighted / total;
    // A penalty can only take the value down. The floor keeps it on 0..1.
    const penalty = weights.agreement * agreement.value01 * agreement.weight;
    agreement.penalty = penalty;
    const value = clamp01(middled - penalty);

    // ------------------------------------------------------------ dish by dish
    const byDish = new Map();
    for (const mark of dishRows) {
      const entry = byDish.get(mark.name) ?? { name: mark.name, values: [] };
      entry.values.push(mark.adjusted);
      byDish.set(mark.name, entry);
    }
    const dishes = (line[side] ?? []).map((name) => {
      const entry = byDish.get(name);
      const dishValue = entry ? unit(mean(entry.values)) : null;
      const share = dishesShare(dishRating, dishValue, entry?.values.length ?? 0, byDish.size);
      return {
        name,
        n: entry?.values.length ?? 0,
        adjustedMean: entry ? mean(entry.values) : null,
        value01: dishValue,
        contribution: share
      };
    });

    sides[side] = {
      side,
      value,
      middled,
      terms: { sideScore, dishRating, agreement, voteShare },
      dishes,
      n: sideScore.n,
      published: sideScore.n >= MIN_SIDE_SCORES
    };
  }

  return { day, meal, line, levels: { side: sideLevels.population, dish: dishLevels.population }, sides };
}

/** One dish's slice of the dish term, so the dish rows add up to the term. */
function dishesShare(dishRating, dishValue, n, count) {
  if (!count || dishValue === null || dishRating.n === 0) return 0;
  return dishRating.contribution / count;
}

/**
 * The running mean and spread. Only days whose label may be published are on
 * the scale: a day with no side scores is not a day we can say anything about.
 * With none, the scale is the middle of 0..1 and one standard deviation.
 */
export function baselineFrom(history) {
  const values = history.flatMap((entry) => entry.values);
  if (values.length < 2) return { mean: 0.5, spread: 1, days: history.length };
  // A spread of floating-point dust is a flat history, not a sharp scale.
  const seen = spread(values);
  return { mean: mean(values), spread: seen > 1e-9 ? seen : 1, days: history.length };
}

/** A day belongs on the scale only when both of its labels may be published. */
export const onScale = (day) => Object.values(day.sides).every((side) => side.published);

/** 1500 + 200 * clamp(z, -1.5, 1.5), clamped to 1200..1800. */
export function eloFor(value, baseline) {
  const z = (value - baseline.mean) / baseline.spread;
  const score = Math.round(EL0 + ELO_POINTS_PER_SD * clamp(z, -ELO_CLAMP.z, ELO_CLAMP.z));
  return clamp(score, ELO_CLAMP.low, ELO_CLAMP.high);
}

/**
 * One entry point: the score, the published band and the terms that made it,
 * for each side of a day and for each dish on it.
 */
export function scoreDay(tables, day, options = {}) {
  const weighed = weighDay(tables, day, options);
  if (!weighed) return null;

  const history = tables.dates
    .filter((date) => date < day)
    .map((date) => {
      const past = weighDay(tables, date, options);
      return past && onScale(past) ? { day: date, values: Object.values(past.sides).map((s) => s.value) } : null;
    })
    .filter(Boolean);
  const baseline = baselineFrom(history);

  for (const side of Object.values(weighed.sides)) {
    side.elo = eloFor(side.value, baseline);
    side.band = band(side.n);
  }
  weighed.baseline = baseline;
  return weighed;
}

/** Every day in order, each scored against the days before it. */
export function runAll(tables, options = {}) {
  const days = [];
  const history = [];
  for (const date of tables.dates) {
    const weighed = weighDay(tables, date, options);
    if (!weighed) continue;
    const baseline = baselineFrom(history);
    for (const side of Object.values(weighed.sides)) {
      side.elo = eloFor(side.value, baseline);
      side.band = band(side.n);
    }
    weighed.baseline = baseline;
    days.push(weighed);
    if (onScale(weighed)) {
      history.push({ day: date, values: Object.values(weighed.sides).map((s) => s.value) });
    }
  }
  return days;
}
