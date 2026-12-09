// The centring rule, written once. Part A and Part B both call this file.
//
// A mark is `{person, value, sides}`. Side scores carry the side the person
// scored; dish marks carry the sides the dish was on that day. The two kinds are
// never mixed: `fitLevels` is called once on side scores and once on dish marks.

export const CENTRING_K = 8;

/** The middle of the 1..5 mark scale, used only when there are no marks at all. */
export const MARK_MIDDLE = 3;

/**
 * Fit one person level per person on the marks it is given, then adjust a mark
 * with those levels. The caller decides which marks are in the fit: for day `d`
 * they are the marks from days before `d`, so the levels never see the day they
 * score.
 *
 * adjusted = population + (n / (n + k)) * (mark - own mean)
 *
 * With enough marks this is `mark - own + population`: the person's habit comes
 * out, the day's real level stays. With almost no marks it is the population
 * level: a stranger cannot invent a scale.
 */
export function fitLevels(marks, { k = CENTRING_K } = {}) {
  const people = new Map();
  for (const mark of marks) {
    const entry = people.get(mark.person) ?? { sum: 0, n: 0, sides: new Set() };
    entry.sum += mark.value;
    entry.n += 1;
    for (const side of mark.sides ?? []) entry.sides.add(side);
    people.set(mark.person, entry);
  }

  const everyone = [...people.values()];
  const bothSides = everyone.filter((p) => p.sides.size >= 2);
  const pool = bothSides.length >= 2 ? bothSides : everyone;
  const marksInPool = pool.reduce((s, p) => s + p.n, 0);
  const population = marksInPool
    ? pool.reduce((s, p) => s + p.sum, 0) / marksInPool
    : null;

  /** A person who has marked both sides is the only one whose offset we trust. */
  const separates = (person) => (people.get(person)?.sides.size ?? 0) >= 2;

  /** The person's own mean: the habit the rule takes out. */
  const level = (person) => {
    const p = people.get(person);
    if (!p) return population ?? MARK_MIDDLE;
    return p.sum / p.n;
  };

  const weight = (person) => {
    const p = people.get(person);
    return p ? p.n / (p.n + k) : 0;
  };

  const adjust = (mark) => {
    const P = population ?? MARK_MIDDLE;
    if (!separates(mark.person)) {
      // A one-side rater joins the population level and stops there: their mark
      // is worth the population level, so it cannot move that side.
      return { adjusted: P, separates: false, own: level(mark.person), weight: 0 };
    }
    const w = weight(mark.person);
    return {
      adjusted: P + w * (mark.value - level(mark.person)),
      separates: true,
      own: level(mark.person),
      weight: w
    };
  };

  return {
    population,
    k,
    people: people.size,
    separable: bothSides.length,
    level,
    weight,
    separates,
    adjust
  };
}
