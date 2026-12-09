// The tests the spec names, written and run against fixtures. Each test names
// the rule it holds, so a failure says which rule broke.

import test from 'node:test';
import assert from 'node:assert/strict';

import { tables, assertBefore, ateSide, LeakError } from './tables.mjs';
import { fitLevels } from './centring.mjs';
import { LINE_SCORE_WEIGHTS, weighDay, scoreDay, band, dishMarksForSide } from './part-a.mjs';
import { predictDay } from './part-b.mjs';
import { score } from './index.mjs';

const D = (n) => `2026-09-${String(n).padStart(2, '0')}`;
const LUNCH = { classicKitchen: ['stew', 'rice'], globalFare: ['curry', 'naan'] };
const PAST = [D(1), D(2), D(3), D(4), D(5)];
const TODAY = D(6);
const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

function build({ dates = [...PAST, TODAY], lunch = {}, sideScores = [], dishRatings = [], votes = [], dishJobs = {} } = {}) {
  return tables({
    menu: dates.map((date) => ({ date, meals: { lunch: lunch[date] ?? LUNCH } })),
    sideScores,
    dishRatings,
    votes,
    dishJobs
  });
}

/** The same people mark both sides every day, so each one is separable. */
function steadyHistory({ dates = PAST, mark = 4, people = ['p1', 'p2', 'p3', 'p4'], lunch = LUNCH } = {}) {
  const out = { sideScores: [], dishRatings: [], votes: [] };
  for (const day of dates) {
    for (const person of people) {
      for (const [side, names] of Object.entries(lunch)) {
        out.sideScores.push({ day, person, side, score: mark });
        out.votes.push({ day, person, side });
        for (const dish of names) out.dishRatings.push({ day, person, dish, rating: mark });
      }
    }
  }
  return out;
}

/** One day's marks, from the given people, at one mark. */
function dayMarks(day, people, mark, lunch = LUNCH) {
  const out = { sideScores: [], dishRatings: [], votes: [] };
  for (const person of people) {
    for (const [side, names] of Object.entries(lunch)) {
      out.sideScores.push({ day, person, side, score: mark });
      out.votes.push({ day, person, side });
      for (const dish of names) out.dishRatings.push({ day, person, dish, rating: mark });
    }
  }
  return out;
}

/**
 * Marks from somebody who only ever touches Classic. No vote: a vote is a real
 * term with its own 0.04, and this fixture is about their mark alone.
 */
function oneSide(people, mark, days = [...PAST, TODAY]) {
  const out = { sideScores: [], dishRatings: [], votes: [] };
  for (const person of people) {
    for (const day of days) {
      out.sideScores.push({ day, person, side: 'classicKitchen', score: mark });
      for (const dish of LUNCH.classicKitchen) out.dishRatings.push({ day, person, dish, rating: mark });
    }
  }
  return out;
}

function merge(...parts) {
  return parts.reduce(
    (out, part) => ({
      sideScores: [...out.sideScores, ...(part.sideScores ?? [])],
      dishRatings: [...out.dishRatings, ...(part.dishRatings ?? [])],
      votes: [...out.votes, ...(part.votes ?? [])]
    }),
    { sideScores: [], dishRatings: [], votes: [] }
  );
}

/**
 * A person who rates every dish on both lines, and gives no side score and no
 * vote. On dish marks alone they look separable; nothing says which side they
 * ate.
 */
function dishOnly(people, mark, days = PAST) {
  const out = { sideScores: [], dishRatings: [], votes: [] };
  for (const person of people) {
    for (const day of days) {
      for (const names of Object.values(LUNCH)) {
        for (const dish of names) out.dishRatings.push({ day, person, dish, rating: mark });
      }
    }
  }
  return out;
}

/** One person's marks on one side's dishes, on one day. No side score, no vote. */
function tapALine(person, mark, side, day = TODAY) {
  return {
    sideScores: [],
    votes: [],
    dishRatings: LUNCH[side].map((dish) => ({ day, person, dish, rating: mark }))
  };
}

// Enough people that a day's label may be published, so the scale is real.
const PEOPLE = Array.from({ length: 24 }, (_, i) => `p${i}`);
const steady = () => merge(steadyHistory({ people: PEOPLE }), dayMarks(TODAY, PEOPLE, 4));

// ---------------------------------------------------------------- Part A rules

test('the weights sum to 1.00, and the vote share is the smallest of them', () => {
  const total = Object.values(LINE_SCORE_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(close(total, 1), `weights sum to ${total}`);
  assert.equal(Math.min(...Object.values(LINE_SCORE_WEIGHTS)), LINE_SCORE_WEIGHTS.voteShare);
});

test('each signal, and the weighted value, lands in 0..1', () => {
  const day = {
    sideScores: [
      { day: TODAY, person: 'p1', side: 'classicKitchen', score: 5 },
      { day: TODAY, person: 'p2', side: 'classicKitchen', score: 5 },
      { day: TODAY, person: 'p3', side: 'globalFare', score: 1 },
      { day: TODAY, person: 'p4', side: 'globalFare', score: 1 }
    ],
    dishRatings: [
      { day: TODAY, person: 'p1', dish: 'stew', rating: 5 },
      { day: TODAY, person: 'p3', dish: 'curry', rating: 1 }
    ],
    votes: [
      { day: TODAY, person: 'p1', side: 'classicKitchen' },
      { day: TODAY, person: 'p3', side: 'globalFare' }
    ]
  };
  const weighed = weighDay(build(merge(steadyHistory(), day)), TODAY);
  for (const side of Object.values(weighed.sides)) {
    for (const [name, term] of Object.entries(side.terms)) {
      if (term.value01 === null) continue;
      assert.ok(term.value01 >= 0 && term.value01 <= 1, `${side.side} ${name} = ${term.value01}`);
    }
    assert.ok(side.value >= 0 && side.value <= 1, `${side.side} value ${side.value}`);
  }
});

test('a line that is not split is never moved by the agreement term', () => {
  const steadyDay = weighDay(build(steady()), TODAY);
  for (const side of Object.values(steadyDay.sides)) {
    assert.equal(side.terms.agreement.value01, 0);
    assert.equal(side.terms.agreement.penalty, 0);
    assert.ok(close(side.value, side.middled), 'a steady line must sit where its signals put it');
  }

  const split = merge(steadyHistory(), {
    sideScores: [
      { day: TODAY, person: 'p1', side: 'classicKitchen', score: 5 },
      { day: TODAY, person: 'p2', side: 'classicKitchen', score: 1 },
      { day: TODAY, person: 'p3', side: 'classicKitchen', score: 5 },
      { day: TODAY, person: 'p4', side: 'classicKitchen', score: 1 }
    ],
    dishRatings: [],
    votes: []
  });
  const classic = weighDay(build(split), TODAY).sides.classicKitchen;
  assert.ok(classic.terms.agreement.value01 > 0, 'a split line must register disagreement');
  assert.ok(classic.value < classic.middled, 'the penalty may only move a line down');
});

test('adding raters who agree must not move the line score', () => {
  // Side scores and dish marks only, the two signals the spec's test names. A
  // vote at 50/50 is a real term that says "the middle", so it is left out.
  const only = (parts) => ({ sideScores: parts.sideScores, dishRatings: parts.dishRatings });
  const base = only(steady());
  const before = scoreDay(build(base), TODAY);

  const many = Array.from({ length: 50 }, (_, i) => `q${i}`);
  const after = scoreDay(
    build(merge(base, only(steadyHistory({ people: many })), only(dayMarks(TODAY, many, 4)))),
    TODAY
  );

  for (const side of Object.keys(before.sides)) {
    assert.ok(close(before.sides[side].value, after.sides[side].value, 1e-12), `${side} value moved`);
    assert.equal(before.sides[side].elo, after.sides[side].elo, `${side} Elo moved`);
    assert.ok(after.sides[side].n > before.sides[side].n, `${side} n did not grow`);
    assert.equal(after.sides[side].band.n, after.sides[side].n);
  }
});

test('leniency must not move a side', () => {
  const generous = ['g1', 'g2', 'g3'];
  const harsh = ['h1', 'h2', 'h3'];
  const past = merge(steadyHistory({ people: generous, mark: 5 }), steadyHistory({ people: harsh, mark: 3 }));

  const kind = scoreDay(build(merge(past, dayMarks(TODAY, generous, 5))), TODAY);
  const mean = scoreDay(build(merge(past, dayMarks(TODAY, harsh, 3))), TODAY);

  // The fixture does look lenient before centring: 5s against 3s.
  const raw = (parts) => {
    const list = parts.sideScores.filter((r) => r.day === TODAY && r.side === 'classicKitchen');
    return list.reduce((s, r) => s + r.score, 0) / list.length;
  };
  assert.ok(raw(merge(past, dayMarks(TODAY, generous, 5))) - raw(merge(past, dayMarks(TODAY, harsh, 3))) === 2);

  for (const side of Object.keys(kind.sides)) {
    assert.ok(
      close(kind.sides[side].value, mean.sides[side].value),
      `${side}: generous ${kind.sides[side].value} vs harsh ${mean.sides[side].value}`
    );
    assert.equal(kind.sides[side].elo, mean.sides[side].elo);
  }
});

test('one strict regular must not sink their kitchen', () => {
  const base = steady();
  const before = scoreDay(build(base), TODAY);
  const after = scoreDay(build(merge(base, oneSide(['strict'], 2))), TODAY);

  assert.ok(after.sides.classicKitchen.elo >= before.sides.classicKitchen.elo, 'Classic fell');
  assert.equal(after.sides.classicKitchen.elo, before.sides.classicKitchen.elo);
});

test('a one-side rater cannot shift that side', () => {
  const base = steady();
  const before = scoreDay(build(base), TODAY);
  const after = scoreDay(build(merge(base, oneSide(['strict'], 2))), TODAY);

  for (const side of ['classicKitchen', 'globalFare']) {
    assert.ok(
      close(before.sides[side].value, after.sides[side].value, 1e-12),
      `${side} moved when a one-side rater was added`
    );
    assert.equal(before.sides[side].elo, after.sides[side].elo);
  }
});

test('the band is the count, and more evidence is never wider', () => {
  assert.equal(band(4).n, 4);
  assert.ok(band(100).halfWidth < band(4).halfWidth);
  assert.ok(band(400).halfWidth <= band(100).halfWidth);
});

test('side scores are centred on side scores, dish marks on dish marks', () => {
  // The same person: 5s for sides, 2s for dishes. Neither scale may pull the
  // other's level.
  const sides = [];
  const dishes = [];
  for (const day of PAST) {
    for (const side of ['classicKitchen', 'globalFare']) {
      sides.push({ day, person: 'x', value: 5, sides: [side] });
      sides.push({ day, person: 'y', value: 2, sides: [side] });
      for (const dish of LUNCH[side]) {
        dishes.push({ day, person: 'x', value: 2, sides: [side] });
        dishes.push({ day, person: 'y', value: 5, sides: [side] });
      }
    }
  }
  const sideLevels = fitLevels(sides);
  const dishLevels = fitLevels(dishes);
  assert.equal(sideLevels.level('x'), 5);
  assert.equal(dishLevels.level('x'), 2);
  assert.equal(sideLevels.level('y'), 2);
  assert.equal(dishLevels.level('y'), 5);
});

// ------------------------------------------------------------------- the cut

test('a mark added on the day being predicted cannot change that day', () => {
  const base = merge(steadyHistory(), dayMarks(TODAY, ['p1', 'p2'], 4));
  const before = predictDay(build(base), TODAY, { baseline: { mean: 0.5, spread: 1 } });
  const after = predictDay(build(merge(base, dayMarks(TODAY, ['p3', 'p4', 'p5'], 1))), TODAY, {
    baseline: { mean: 0.5, spread: 1 }
  });

  assert.deepEqual(
    Object.fromEntries(Object.entries(after.sides).map(([s, v]) => [s, v.value])),
    Object.fromEntries(Object.entries(before.sides).map(([s, v]) => [s, v.value]))
  );
});

test('a past read never returns a row from the scored day', () => {
  const t = build(merge(steadyHistory(), dayMarks(TODAY, ['p1'], 4)));
  const marks = t.dishMarksBefore(TODAY);
  assert.ok(marks.length > 0, 'the fixture has past marks');
  assert.ok(marks.every((m) => m.day < TODAY), 'a row from the scored day came back');
  assert.throws(() => assertBefore([{ day: TODAY }], TODAY, 'dish_ratings'), LeakError);
});

test('Part B reads no vote and no side score', () => {
  const past = steadyHistory();
  const withVotes = build(merge(past, dayMarks(TODAY, ['p1', 'p2'], 4)));
  const without = build({ dishRatings: past.dishRatings });
  const baseline = { mean: 0.5, spread: 1 };
  const a = predictDay(withVotes, TODAY, { baseline });
  const b = predictDay(without, TODAY, { baseline });
  for (const side of Object.keys(a.sides)) {
    assert.equal(a.sides[side].value, b.sides[side].value, `${side}: a vote or a side score reached Part B`);
  }
});

// -------------------------------------------------------------- the entry point

test('the entry point gives each side and each dish its score, band and terms', () => {
  const out = score(build(steady()), TODAY);
  for (const side of Object.keys(out.sides)) {
    const entry = out.sides[side];
    assert.ok(Number.isFinite(entry.score), `${side} has no score`);
    assert.equal(entry.band.n, entry.n);
    assert.ok(entry.band.n > 0);
    for (const name of ['sideScore', 'dishRating', 'agreement', 'voteShare']) {
      assert.ok(entry.terms[name], `${side} is missing the ${name} term`);
    }
    for (const dish of entry.dishes) {
      assert.equal(typeof dish.name, 'string');
      assert.ok(dish.n > 0);
      assert.equal(typeof dish.contribution, 'number');
    }
  }
});

test('a stuffed vote moves the line no further than the 0.04 weight allows', () => {
  const base = steady();
  const before = scoreDay(build(base), TODAY);

  const stuffed = merge(base, {
    sideScores: [],
    dishRatings: [],
    votes: Array.from({ length: 40 }, (_, i) => ({ day: TODAY, person: `r${i}`, side: 'classicKitchen' }))
  });
  const after = scoreDay(build(stuffed), TODAY);

  const moved = Math.abs(before.sides.classicKitchen.value - after.sides.classicKitchen.value);
  assert.ok(moved <= 0.04 + 1e-9, `a vote shift moved the value by ${moved}`);
  assert.ok(
    close(before.sides.classicKitchen.terms.dishRating.raw, after.sides.classicKitchen.terms.dishRating.raw),
    'the food terms moved with the votes'
  );
});

// ------------------------------------- a dish mark needs a known side to count

test('a dish mark from someone who did not eat that side must not move that side\u2019s line score', () => {
  // The tapper rated both lines on earlier days, so nothing about them looks
  // one-sided. Today they rate Global Fare's dishes only, and give no side score
  // and no vote: we do not know which line they ate.
  const base = merge(steady(), dishOnly(['tapper'], 5));
  const before = scoreDay(build(base), TODAY);
  const after = scoreDay(build(merge(base, tapALine('tapper', 1, 'globalFare'))), TODAY);

  for (const side of Object.keys(before.sides)) {
    assert.ok(
      close(before.sides[side].value, after.sides[side].value, 1e-12),
      `${side} moved on a mark from someone with no known side`
    );
    assert.equal(before.sides[side].elo, after.sides[side].elo, `${side} Elo moved`);
    assert.equal(
      after.sides[side].terms.dishRating.n,
      before.sides[side].terms.dishRating.n,
      `${side} dish term counted a mark with no known side`
    );
    assert.equal(
      after.sides[side].terms.dishRating.raw,
      before.sides[side].terms.dishRating.raw,
      `${side} dish mean moved on a mark with no known side`
    );
  }

  const global = after.sides.globalFare.terms.dishRating;
  assert.equal(global.from, 48 + 2, 'the marks on the line are still counted up');
  assert.equal(global.unattributed, 2, 'the two tap-only marks must be reported, not hidden');

  // The mark is still food-only evidence. Part B reads it, and a low mark on one
  // dish of the line moves that dish's own belief for the days after.
  const later = merge(base, {
    sideScores: [],
    votes: [],
    dishRatings: [{ day: TODAY, person: 'tapper', dish: 'curry', rating: 1 }]
  });
  const dates = [...PAST, TODAY, D(7)];
  const withMark = predictDay(build({ dates, ...later }), D(7), { baseline: { mean: 0.5, spread: 1 } });
  const without = predictDay(build({ dates, ...base }), D(7), { baseline: { mean: 0.5, spread: 1 } });
  const curry = (model) => model.sides.globalFare.dishes.find((d) => d.name === 'curry').value;
  assert.ok(withMark.fitted.marks > without.fitted.marks, 'Part B did not read the mark');
  assert.ok(curry(withMark) < curry(without), 'the dish belief must still take the mark in');
});

test('a dish mark from a known eater does count', () => {
  const base = merge(steady(), dishOnly(['eater'], 5));
  const plain = scoreDay(build(base), TODAY);

  // The same mark, and one row that says which side the person ate. Both routes
  // must be enough: a side score for the side, and a vote for it.
  const proof = [
    ['side score', { sideScores: [{ day: TODAY, person: 'eater', side: 'globalFare', score: 4 }] }],
    ['vote', { votes: [{ day: TODAY, person: 'eater', side: 'globalFare' }] }]
  ];
  for (const [route, row] of proof) {
    const fed = scoreDay(build(merge(base, tapALine('eater', 1, 'globalFare'), row)), TODAY);
    const dish = fed.sides.globalFare.terms.dishRating;
    assert.equal(
      dish.n,
      plain.sides.globalFare.terms.dishRating.n + 2,
      `${route}: the known eater's two marks were not counted`
    );
    assert.notEqual(dish.raw, plain.sides.globalFare.terms.dishRating.raw, `${route}: dish mean did not move`);
    assert.ok(
      !close(fed.sides.globalFare.value, plain.sides.globalFare.value, 1e-12),
      `${route}: the line score did not move`
    );
    // Classic's dish term must not take a Global Fare eater's mark. Its vote
    // share may move under the vote route: that is a real term, not the dish mark.
    assert.equal(fed.sides.classicKitchen.terms.dishRating.n, plain.sides.classicKitchen.terms.dishRating.n, `${route}: Classic counted the mark`);
    assert.equal(fed.sides.classicKitchen.terms.dishRating.raw, plain.sides.classicKitchen.terms.dishRating.raw, `${route}: Classic's dish mean moved`);
    if (route === 'side score') {
      assert.ok(
        close(fed.sides.classicKitchen.value, plain.sides.classicKitchen.value, 1e-12),
        `${route}: Classic moved on a Global Fare eater`
      );
    }
    assert.equal(fed.sides.globalFare.terms.dishRating.unattributed, 0, `${route}: a known eater was dropped`);
  }
});

test('no dish mark reaches a side term without a side score or vote for that person and day', () => {
  const fixture = merge(steady(), dishOnly(['tapper'], 5), tapALine('tapper', 1, 'globalFare'));
  fixture.dishRatings.push({ day: TODAY, person: 'p1', dish: 'stew', rating: 2 });
  const t = build(fixture);
  const weighed = weighDay(t, TODAY);
  const eaters = t.eatersOn(TODAY);

  for (const [side, entry] of Object.entries(weighed.sides)) {
    // What the fixture says should count: a mark on this side's dishes, from a
    // person with a row that names this side that day.
    const expected = fixture.dishRatings.filter(
      (r) => r.day === TODAY && LUNCH[side].includes(r.dish) && ateSide(eaters, r.person, side)
    ).length;
    assert.equal(entry.terms.dishRating.n, expected, `${side}: term n is not the known eaters`);
    assert.equal(
      entry.terms.dishRating.n + entry.terms.dishRating.unattributed,
      entry.terms.dishRating.from,
      `${side}: a mark is counted twice or lost`
    );

    const marks = t.dishMarksOn(TODAY).map((m) => ({ ...m, separates: true }));
    for (const mark of dishMarksForSide(marks, eaters, side)) {
      assert.ok(
        ateSide(eaters, mark.person, side),
        `${mark.person}'s mark reached ${side} with no side score or vote`
      );
    }
  }
});

