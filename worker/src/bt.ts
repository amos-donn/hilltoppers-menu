/**
 * Bradley–Terry strengths from pairwise comparisons.
 *
 * P(A beats B) = sA / (sA + sB), where s is a dish's strength. The strengths are
 * fitted by maximum likelihood on the log scale with the standard
 * minorise-maximise iteration (Hunter 2004), which is the same as the classical
 * Zermelo fit and never decreases the likelihood.
 *
 * Scale. The model only fixes the ratio between strengths, not their size: every
 * strength could be doubled and every probability would stay the same. The
 * anchor is therefore the geometric mean of all strengths, held at 1, so "1.00"
 * is a typical dish, the numbers do not creep upward with each iteration, and
 * two fits of the same data give the same scale.
 *
 * A dish that lost every comparison has no finite maximum-likelihood strength.
 * It is held at a small floor (FLOOR), with an interval wide enough that the
 * page's minimum-comparison rule hides it anyway. Adding a phantom opponent
 * instead looks tidy but breaks the iteration: it feeds in wins that no real
 * comparison paid for, and the strengths then diverge.
 *
 * Ties are half a win to each side, which is the usual Bradley–Terry treatment.
 */

export interface BtPair {
  a: string;
  b: string;
  /** How much this comparison counts. 1 is a plain one. */
  weight: number;
  /** A draw is half a win each; nothing else changes. */
  draw?: boolean;
}

export interface BtDish {
  strength: number;
  logStrength: number;
  /** Standard error of the log-strength, from the fit's information matrix. */
  se: number;
  /** How many weighted comparisons this dish took part in. */
  weight: number;
  /** How many comparisons, regardless of weight. */
  comparisons: number;
  /** 95% interval on the strength. */
  low: number;
  high: number;
}

export interface BtResult {
  dishes: Record<string, BtDish>;
  /** Comparisons used, and their total weight. */
  comparisons: number;
  weight: number;
  iterations: number;
  converged: boolean;
}

export interface BtOptions {
  /** Least absolute change in log-strength that counts as settled. */
  tolerance?: number;
  maxIterations?: number;
  /** z for the interval. 1.96 is 95%. */
  z?: number;
}

/**
 * A dish that wins every comparison has no finite maximum-likelihood strength —
 * the likelihood keeps rising as its strength grows. The same is true, upside
 * down, for a dish that loses every one. Both are capped on the log scale, which
 * turns an infinite answer into a very strong (or very weak) one with an
 * enormous interval, and lets the iteration settle. The cap is a win rate of
 * about 95% against an average dish: strong, but not a fantasy of invincibility.
 */
export const LOG_CAP = 3;
const MIN_STRENGTH = Math.exp(-LOG_CAP);
const MAX_STRENGTH = Math.exp(LOG_CAP);
/** A cap on the reported interval, so the JSON never carries Infinity. */
const MAX_SE = 30;

export function fitBradleyTerry(
  ids: string[],
  pairs: BtPair[],
  options: BtOptions = {}
): BtResult {
  // Settled means every strength moved by less than a hundredth of a percent —
  // far below what two decimal places can show. A tighter test is meaningless
  // with a damped step and would spin on a data set with an undefeated dish.
  const tolerance = options.tolerance ?? 1e-5;
  const maxIterations = options.maxIterations ?? 2000;
  const z = options.z ?? 1.96;

  // Every dish the caller asked about starts at the anchor's strength, so a
  // dish with no comparisons comes back at 1.00 rather than at zero.
  const strengths = new Map<string, number>();
  for (const id of ids) strengths.set(id, 1);

  // w[i] is the weighted wins (a draw is half); n is the weight between i and j.
  const wins = new Map<string, number>();
  const matches = new Map<string, number>();
  const between = new Map<string, Map<string, number>>();
  const comparisons = new Map<string, number>();
  let totalWeight = 0;

  const link = (from: string, to: string, weight: number) => {
    let row = between.get(from);
    if (!row) {
      row = new Map<string, number>();
      between.set(from, row);
    }
    row.set(to, (row.get(to) ?? 0) + weight);
  };

  for (const pair of pairs) {
    if (!strengths.has(pair.a) || !strengths.has(pair.b)) continue;
    if (!(pair.weight > 0)) continue;
    const half = pair.draw ? 0.5 : 1;
    wins.set(pair.a, (wins.get(pair.a) ?? 0) + pair.weight * half);
    wins.set(pair.b, (wins.get(pair.b) ?? 0) + pair.weight * (1 - half));
    link(pair.a, pair.b, pair.weight);
    link(pair.b, pair.a, pair.weight);
    matches.set(pair.a, (matches.get(pair.a) ?? 0) + pair.weight);
    matches.set(pair.b, (matches.get(pair.b) ?? 0) + pair.weight);
    comparisons.set(pair.a, (comparisons.get(pair.a) ?? 0) + 1);
    comparisons.set(pair.b, (comparisons.get(pair.b) ?? 0) + 1);
    totalWeight += pair.weight;
  }

  const denominator = (id: string) => {
    const row = between.get(id);
    if (!row) return 0;
    let sum = 0;
    for (const [other, weight] of row) {
      sum += weight / ((strengths.get(id) ?? 1) + (strengths.get(other) ?? 1));
    }
    return sum;
  };

  let iterations = 0;
  let converged = false;
  while (iterations < maxIterations) {
    iterations += 1;
    let largestChange = 0;
    const next = new Map<string, number>();
    for (const id of ids) {
      const top = wins.get(id) ?? 0;
      const bottom = denominator(id);
      // A dish that never won, or never played, keeps its previous value; the
      // caps stop a zero that could never be logged, and an undefeated dish that
      // would otherwise run away.
      const value = bottom > 0 && top > 0 ? top / bottom : (strengths.get(id) ?? 1);
      next.set(id, Math.min(MAX_STRENGTH, Math.max(MIN_STRENGTH, value)));
    }
    // The fit only fixes ratios, so the scale is pinned by holding the
    // geometric mean at 1. Without this the phantom draws against the anchor
    // make every strength creep upward and the iteration never settles.
    let logSum = 0;
    for (const value of next.values()) logSum += Math.log(value);
    const scale = Math.exp(logSum / next.size);
    for (const [id, value] of next) {
      const before = strengths.get(id) ?? 1;
      const scaled = scale > 0 ? value / scale : value;
      const clamped = Math.min(MAX_STRENGTH, Math.max(MIN_STRENGTH, scaled));
      // Half a step, on the log scale. On a perfectly ordered set the model is
      // flat along a ridge and a plain step rocks between two answers for ever;
      // damping removes that without moving the fixed point.
      const normalised = Math.exp(0.5 * Math.log(before) + 0.5 * Math.log(clamped));
      largestChange = Math.max(largestChange, Math.abs(Math.log(normalised / before)));
      strengths.set(id, normalised);
    }
    if (largestChange < tolerance) {
      converged = true;
      break;
    }
  }

  // A dish that won every comparison, or lost every one, has no settled
  // maximum-likelihood strength: the answer is "as strong (or weak) as it can
  // be". That is the cap, said plainly, rather than whatever the loop reached
  // when it ran out of iterations.
  for (const id of ids) {
    const played = matches.get(id) ?? 0;
    if (played <= 0) continue;
    const won = wins.get(id) ?? 0;
    if (won >= played - 1e-9) strengths.set(id, MAX_STRENGTH);
    else if (won <= 1e-9) strengths.set(id, MIN_STRENGTH);
  }

  const dishes: Record<string, BtDish> = {};
  for (const id of ids) {
    const strength = strengths.get(id) ?? 1;
    const row = between.get(id);
    // Fisher information for this dish: sum over opponents of n * p * (1 - p).
    let information = 0;
    if (row) {
      for (const [other, weight] of row) {
        const sOther = strengths.get(other) ?? 1;
        const p = strength / (strength + sOther);
        if (!Number.isFinite(p)) continue;
        information += weight * p * (1 - p);
      }
    }
    // A dish at a cap has almost no information, so its interval is capped too;
    // it then reads as "somewhere in here" rather than as a precise figure.
    const rawSe = information > 0 ? 1 / Math.sqrt(information) : MAX_SE;
    const se = Math.min(rawSe, MAX_SE);
    const logStrength = Math.log(strength);
    dishes[id] = {
      strength,
      logStrength,
      se,
      weight: row ? [...row.values()].reduce((sum, w) => sum + w, 0) : 0,
      comparisons: comparisons.get(id) ?? 0,
      low: Math.max(Math.exp(logStrength - z * se), 1e-3),
      high: Math.min(Math.exp(logStrength + z * se), 1e4)
    };
  }

  return {
    dishes,
    comparisons: [...comparisons.values()].reduce((sum, n) => sum + n, 0) / 2,
    weight: totalWeight,
    iterations,
    converged
  };
}
