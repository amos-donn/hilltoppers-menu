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
 *
 * SHRINKING (the prior). A dish with four ratings and one with forty are not
 * equally known. Given each dish's evidence count n (the number of different
 * raters), two things change:
 *
 * 1. Every comparison is weighted by the confidence of BOTH dishes in it,
 *    n / (n + k). A pair where both dishes are well rated keeps its weight; a
 *    pair where one has two votes counts for much less.
 * 2. Each fitted strength is pulled toward the mean by the same factor
 *    k / (n + k): "strength ≈ 1.00" is the prior, and k raters are worth as
 *    much as that prior. So `log(strength) = fitted log-strength × n/(n+k)`.
 *
 * This is a prior, not a multiplier. Strength is never multiplied by the number
 * of ratings: a popular bad dish keeps its low strength and only gains a
 * narrower interval, and a dish everyone rates 1 star stays near the bottom.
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
  /**
   * n/(n+k) for this dish's evidence: how much of its fitted strength survived
   * the prior. 1 means the prior did nothing (no evidence map was given).
   */
  confidence: number;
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
  /**
   * How many different raters stand behind each dish. With this and `prior`, the
   * fit weights comparisons by confidence and shrinks thin dishes toward the
   * mean (see the note at the top of this file). Without it, the plain fit.
   */
  evidence?: Map<string, number>;
  /**
   * k in n/(n+k) and k/(n+k), in raters: how many raters a dish needs before
   * the prior stops mattering. A larger k shrinks thin dishes harder.
   */
  prior?: number;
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
  const tolerance = options.tolerance ?? 1e-3;
  const maxIterations = options.maxIterations ?? 2000;
  const z = options.z ?? 1.96;
  const evidence = options.evidence;
  const prior = options.prior ?? 0;

  // n/(n+k). No evidence map, or no prior, means every dish is taken at face
  // value and this is the plain fit.
  const confidenceOf = (id: string): number => {
    if (!evidence || prior <= 0) return 1;
    const n = Math.max(0, evidence.get(id) ?? 0);
    return n / (n + prior);
  };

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
    // Both dishes' confidence: a pair where one side is barely known is weak
    // evidence about the other. This is knob 1 of the shrinking, and it never
    // turns into a reward for being popular — it only scales down.
    const weight = pair.weight * confidenceOf(pair.a) * confidenceOf(pair.b);
    if (!(weight > 0)) continue;
    const half = pair.draw ? 0.5 : 1;
    wins.set(pair.a, (wins.get(pair.a) ?? 0) + weight * half);
    wins.set(pair.b, (wins.get(pair.b) ?? 0) + weight * (1 - half));
    link(pair.a, pair.b, weight);
    link(pair.b, pair.a, weight);
    matches.set(pair.a, (matches.get(pair.a) ?? 0) + weight);
    matches.set(pair.b, (matches.get(pair.b) ?? 0) + weight);
    comparisons.set(pair.a, (comparisons.get(pair.a) ?? 0) + 1);
    comparisons.set(pair.b, (comparisons.get(pair.b) ?? 0) + 1);
    totalWeight += weight;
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
    // The prior pulls the strength toward the mean, so the reported interval is
    // on the pulled-in value: both its centre and its width shrink together.
    const confidence = confidenceOf(id);
    const se = Math.min(rawSe, MAX_SE) * confidence;
    const logStrength = Math.log(strength) * confidence;
    const pulled = Math.exp(logStrength);
    dishes[id] = {
      strength: pulled,
      logStrength,
      confidence,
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
