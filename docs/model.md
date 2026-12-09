# The line score, and the model that tries to match it

Two things live here, and they are not the same thing.

- **Part A — our own score.** One number per side per day. It is built from
  every signal the page collects. Nobody external gives it to us: we make it.
  This is the target, the truth we measure against.
- **Part B — the food-only model.** It reads only the menu. It never reads a
  vote, a side score or a popularity number. Its job is to reach Part A's
  number from the food alone.

The old target — predict which side gets more votes — is gone. Votes are one
small input to Part A and nothing more. A poll says where people went. It does
not say whether the food was good, and it is not what we are trying to copy.

---

# Part A — the line score

## What it is

For each side, on each day, one number on the Elo scale: **around 1500, where
1600 means a side that ate better than most days and 1400 a side that ate worse.**
Classic Kitchen and Global Fare each get their own number for that day.

The number is not the mean of the side scores. A mean of five 4s from five
people says nothing about the other three hundred people who ate. The line score
uses every measured signal at once, weighted by how much each one can tell us,
and each signal is shrunk by how many people stood behind it.

The line score is the number we try to match. **Not the vote count.** If a side
wins the vote and scores badly, its line score goes down anyway.

Every mark it uses is first centred on the person who gave it. See the centring
rule below.

## The centring rule: who gave the mark must not decide the number

Both of Part A's numeric terms are means of marks, and a raw mean carries the
person who gave it. A day that five generous graders rated scores high whatever
was on the plate. A kitchen whose regulars mark hard reads as weak all year —
and then Part B, which is asked to learn from food, learns "this kitchen is
worse" when the truth is "its raters are harsher". The gap between the two
halves would carry that error too, because Part B takes the person out and Part
A would not.

So one rule fixes what a mark is. **It is written here, once, and Part B cites
it.** Before any mark is used, it is centred on the person who gave it:

- **A person's own level** is the mean of their own marks, over all their marks,
  across all days, on the same kind of thing. Side scores are centred on side
  scores, and dish marks on dish marks. The two are never mixed: they are
  different scales.
- **A person's adjusted mark** is their mark, minus their own level, plus the
  population level. The day's real level stays: a good day is still a good day.
  The person's habit goes: a hard grader no longer sinks the side they picked.
- **A person with few marks has no reliable personal level.** Their own level is
  pulled toward the population level by `n / (n + k)`, with its own `k`. Someone
  with one or two marks is treated close to an average grader, and cannot invent
  a scale for themselves.
- **A person who has only ever marked one side is a special case.** Their level
  and that side's level cannot be separated from their marks alone: if they
  always ate Classic and always mark low, nothing in their marks says whether
  Classic is weak or they are strict. So their marks are **not** used to move
  that side above or below the population level. Their marks join the population
  level and stop there. Only a person with marks on both sides — or whose rated
  dishes appear on both — may carry a personal offset that shifts a side's
  number. That is the difference between a correction and a guess.

Both numeric terms then use adjusted marks, and nothing else about them changes:

- **mean side score (0.58)** is the mean of adjusted side scores, for that side
  on that day,
- **mean dish rating (0.30)** is the mean of adjusted dish marks on that line,
  for that side on that day.

This is the same person effect Part B removes, applied at the target as well.
Part A and Part B now define a mark the same way.

The two `k` values are separate. The centring rule has its own `k` for a
person's level, and rule 2 below has a `k` for each signal. They are not the same
number, and one does not replace the other.

## The signals and their weights

All weights in one place. They must sum to 1.00, and a test asserts that. When
the code is written this is one constant, `LINE_SCORE_WEIGHTS`, in one file; the
table below is that constant.

| signal | weight | why this weight |
| --- | --- | --- |
| mean **adjusted** side score, 1 to 5 | **0.58** | The only signal that answers the question directly, from people who ate the side. It is one response per person per day, so there are few of them, but each one is about the meal as a whole. It carries the most weight because it is the closest thing to the truth we have. |
| mean **adjusted** dish rating on that side | **0.30** | Many more rows than side scores: every dish can be rated by anyone. It sees individual dishes, which the side score cannot. It is still below the side score because a dish rating is about one plate, not the meal, and a person may rate a dish they did not eat as their own meal. It rises from 0.24 to 0.30 because it now shares the score with only one measure of the meal and one measure of how secure that measure is, and because it is the many-rows signal that sees individual plates. |
| agreement (spread of the scores) | **0.08** | A **penalty**, not a signal. A line everyone splits on is not a secure 4. Wide disagreement pulls the line score toward the middle, where we are sure of less. It may only ever move a line score **down**: it never pushes a line up, and a line that is not split is not moved by it at all. |
| **vote share** | **0.04** | The smallest weight of all, on purpose, and the **only count-based term left in the score**. It says who came, not how good the food was. Its only job is to record that one line drew the crowd, which is a real thing about the day but a poor thing to call quality. |
|  | **1.00** | |
| (rating coverage) | **removed** | How many people rated is not evidence about the meal. See below. |
| (dish coverage) | **removed** | How much of the line got rated is not evidence about the meal. See below. |

Three rules keep the weights honest:

1. **Votes are the smallest weight, always.** If a change would make vote share
   larger than any other signal, the change is wrong. Vote share is also the only
   count-based term in the score. No count may enter the score by any other name.
2. **Every signal is shrunk before it is weighted**, by `n / (n + k)` with its
   own `k`, so a signal with three people behind it moves the line score by
   very little however loud it looks.
3. **Every signal is normalised to 0..1 before it is weighted**, and a test
   asserts each one's range. A term that can leave 0..1 cannot be weighted
   against the others.

### Why coverage left the score

Rating coverage and dish coverage took 0.20 of the score, together. That is not
the food. It is who came and who was bothered to rate. Two problems came from
it:

- **The score was not quality.** On full data, a line that more people visited
  scored higher than an identical meal that fewer people visited, because more
  rated it and more of it got rated. That is the popularity number this design
  set out to remove. The vote share is held at 0.04 to keep popularity out;
  coverage let in five times as much by another name.
- **Part B could never reach it.** Part B may read no count and no popularity
  number, so two pure counts in Part A put a piece in every gap that no
  food-only model can close. The gap then stops being a measure of the model.

It was also a double count. The shrinkage `n / (n + k)` already stops a thin day
from looking loud. Coverage charged for the same thing again, and then added it
to the score as if it were evidence about the meal.

Coverage is now two things, and neither is the score:

1. **Shrinkage.** `n / (n + k)` stays, per signal, with its own `k`.
2. **A published band, beside the score.** Every line score is reported with
   the number of side scores behind it, `n`, and the page shows that number next
   to the score. A 1600 from 4 people and a 1600 from 40 are shown as the same
   score with a different band. The score does not move. The reader sees how
   much stands behind it. The band is reported as `n`; how wide it is drawn is
   set when the code is written, and a test asserts that more evidence never
   gives a wider band.

### Tests that hold Part A's rules

- **The weights** sum to 1.00.
- **Each signal** lands in 0..1.
- **A line that is not split** is never moved by the agreement term.
- **Adding raters who agree must not move the line score.** Take a day with `n`
  side scores at a steady 4, and rate every dish. Add another 50 people giving
  the same 4. The line score must not change, beyond floating point. Only the
  reported `n` and the band may change. With the old coverage weights this
  score rose. That was the bug, and this test is what proves it is gone.
- **Leniency must not move a side.** Take one day. Rate it with a group of
  generous people, and separately with a group of harsh people, where both
  groups marked both sides on earlier days. Both groups must give the same two
  line scores for that day. With raw means the generous day scored higher. That
  was the bug.
- **One strict regular must not sink their kitchen.** Add one person who marked
  only Classic, every time, two points below the population. Classic's line
  score must not fall. Only their presence at the population level may count.

## From the weighted mean to the Elo scale

The weighted mean lands on a 0 to 1 scale. It is mapped to the Elo scale against
a running baseline:

```
z     = (weighted mean - running mean) / running spread
score = round(1500 + 200 * clamp(z, -1.5, 1.5))
```

So one standard deviation is 200 points, and the number is clamped to
1200 to 1800 so one strange day cannot put a line at 2000. The running mean and
spread come from every past day, so the score says "better or worse than a usual
day", which is what a reader wants, and not "better or worse than an arbitrary
fixed target".

## What a line score is not

- It is not a probability. Two lines on one day can both be at 1520.
- It is not comparable across different menus without Part B: a 1600 on a day of
  chicken and rice is not the same meal as a 1600 on a day of curry.
- It is not final. It is one label per side per day; the model's whole purpose is
  to reach it from the food, not to replace it.
- It is not a statement that many people agreed. The number of people behind it
  is published beside it, never inside it.

---

# Part B — the food-only model

## What it may read

Only the menu and its past: the dishes on each side of the day being predicted,
their names and ids, their jobs (main, starch, veg, sauce), their pairs,
ingredients and nutrition, and the dish ratings history.

**The cut.** For a day `d`, Part B may read a dish rating only when that
rating's own day is **before** `d`. The model gets the menu and the past, and
**none** of the day it is predicting: no dish rating, no side score and no vote
from `d`. That is one rule, and the code enforces it by passing the fit a date
bound — the fit for day `d` reads only rows with `day < d` — and not by a
comment. A test asserts that the bound holds.

It may **not** read:

- the vote on any day (`votes`),
- the side score on any day (`side_scores`),
- the line score (`line_score`),
- the vote share, or any popularity count,
- a same-day dish rating: any `dish_ratings` row whose day is `d`,
- any `menu_days` or `menu_dishes` row from the day being predicted, used as
  evidence. That day's line-up is the question, not the answer. Only its list of
  dishes and their side is read.

Those are the things it is trying to reproduce. The test in the code must assert
each one: the fit is given the menu tables and the dish ratings up to `d - 1`,
and nothing else.

## A rating is a comparison, not a mark

This is the heart of it, and it is where a simple average goes wrong.

A 4 is not worth 4. A 4 on a day of two weak dishes says "the best of a bad
lot". A 4 on a day of two strong dishes says "as good as the rest". Across the
year the ratings stay in place and are preserved, so the same 4 means different
things on different days unless the day and the plate are taken out first.

Part A's centring rule is the first step here, and it is the same rule. The
person's own level comes out of every dish mark, and a person who has only ever
marked one side cannot move that side. Part B does not restate that step; it
cites it. It adds one step of its own.

So every rating is turned into a comparison: **this dish against the rest of
what was on the plate that day, after removing the person's own scale and how
good the day was overall.** The person's scale is the centring rule in Part A.
Beyond it, two things come out before anything is learned:

1. **the day's level** — how good that day's plates were overall,
2. what is left: the dish's standing against its own plate that day.

A dish is then judged on those residuals, not on raw stars. The target uses the
same definition of a mark, so the gap between target and model is about the
food, not about who rated.

## Dish numbers move like Elo

A dish's number is a belief that is **updated**, never replaced. One new rating
moves it; it does not overwrite it. Concretely:

```
new = old + K * (result - expected(old))
```

where `result` is the dish's standing that day (from the comparisons above,
mapped to 0..1) and `expected` is what its current number predicted. `K` is
larger for a dish with few ratings and smaller for a dish with many, so a
well-known dish is not thrown around by one person.

Numbers carry from day to day and **decay slowly** toward the middle: old
evidence fades instead of vanishing. A dish served in September and again in
December keeps most of what it earned but not all of it, and a dish that has
not appeared for months sits closer to neutral.

Popularity is **not** part of this number. It sits beside it as its own term,
with its own weight, and the two are reported apart. A dish can be popular and
ordinary, and both facts are kept.

## Jobs and pairs

- **Jobs.** Each dish is tagged `main`, `starch`, `veg` or `sauce` by hand.
  A line of two mains is a different meal from a main and a veg, so job enters
  as its own term, not only as a dish interaction.
- **Pairs.** What the dish numbers and the jobs do not explain goes to pairs of
  dishes and pairs of jobs. A pair is learned only once it has evidence, and it
  is pulled hard toward zero until then (weight `n / (n + 5)`). Pairs count from
  repeats **across people**, not across days: ten people on one day judge that
  combination.

## One number per side per day, from all of it at once

The side's number for a day is not the mean of its dish numbers. It is the value
that best fits everything known about that line, at the same time:

```
line(s, d) = grand mean
           + mean of dish numbers on the line
           + job terms for the line
           + dish pair terms on the line
           + job pair terms on the line
           + belief about this line against the other line, from earlier days only
```

The last term is **not** a same-day comparison. A head-to-head on day `d` would
use the result of the day it is predicting: that is the answer, not a clue. The
term is a **persistent, centred belief** between the two sides. For each pair of
sides it holds how much one tends to beat the other, learned only from days
before `d`. It has a mean of zero, so it cannot absorb a general bias toward a
side or a general level for the day. A pair of sides that have not met before
gets a value of zero.

There is no count term in this formula, and now there is none in Part A either.
The model's target and the model's own terms describe the same thing.

The connections are the model. Drawn out:

```
person ── scale ─────────────┐
                             ├── rating ── dish ── job ── pair ── line(s, d)
day ──── level ──────────────┘                                   │
                                                                 ├── the other line (past meetings only)
popularity ── (separate term, its own weight, never inside quality)
```

Everything in that graph is fitted together, and every node is shrunk by how much
evidence stands behind it. There is no per-layer training step.

## How its accuracy is measured

Part B's output for a day is a pair of numbers, one per side. Part A gives the
pair of numbers to match. **The gap between them is the model's score**, and it
is the number we report, once for each of the three checks below. Lower is
better. Nothing else is reported as the model's performance — not vote accuracy,
not a rating average.

## The three checks

1. **Match the full Part A score.** Fit Part B against Part A built from every
   signal, votes included (at their 0.04).
2. **Match a Part A score rebuilt with the vote share removed.** The same fit,
   against a Part A where the vote term is deleted and the other weights
   rescaled to 1.00.
3. **Match a Part A score rebuilt with the dish-rating term removed.** The same
   fit, against a Part A where the mean dish rating (0.30) is deleted and the
   other weights are rescaled to 1.00.

What each one tells us:

- **Full Part A** says only that the model can reach the target we publish. It
  is the weakest of the three, on its own.
- **Without the vote share** says whether the food is doing the work, or whether
  the model has found a way to reproduce visits.
- **Without the dish ratings** is the clean test. Part A leans on dish ratings at
  0.30, and Part B is allowed to read past dish ratings, so matching the full
  score is partly circular: the model can rebuild most of that term from the
  same ratings Part A was built from. Deleting the term and fitting again takes
  the shared input away.

Then read the three gaps together:

- **All three close** — the food is doing the work. The model reaches the line
  score, it does not need visits, and it is not just repeating the dish ratings
  back. This is the result we want.
- **Only the full one is close** — the model is copying visits, or it is
  rebuilding Part A's dish term out of the same ratings. Either way its accuracy
  says nothing about the food. The report must say this plainly, and it must not
  be presented as a good model.
- **Full and no-votes close, no-dish-ratings wide** — the match rests on the
  dish ratings, which the model got for free. The food-only claim is not shown.

A model that matches only the full Part A score is not evidence of anything.
This check set exists because a model can score well on a target that is mostly
popularity, or mostly an input it was handed.

## Evaluation rules

These do not change with the target.

**Held-out days.** Split by date, not at random. The last five days are never in
the fit. A random split leaks: people on the same day share the same line-up, so
the same meal lands on both sides of the line.

**Reported apart.** Two numbers, never one:

- **seen line-ups** — days whose set of dishes appeared in the training days,
- **unseen line-ups** — days whose set never appeared. This is the honest test
  of a new menu.

**The 92% claim.** That number was measured on line-ups the model had seen. It
may be repeated only with the words "seen line-ups". It is not a claim about a
menu nobody has served yet.

**Unseen days say they are unseen.** When a prediction covers a line-up with no
training days behind it, the page says so. No confidence word is allowed there.

**Follower measure.** Two numbers, reported with the score and not instead of it:

- **take-up**: how many people saw a tip and voted for the line it named, over
  how many saw it,
- **followers against everyone**: the mean side score of the people who took the
  tip, next to the mean of those who did not, on the same days.

If followers do not score better, the tip is not working, whatever its vote
accuracy says.

**Sample floor.** No number is reported from fewer than 20 side scores or 20
held-out days. Under that, the page says the model is not ready and gives the
count, as it does today for votes.

---

## What exists today, and what does not

| data | today | note |
| --- | --- | --- |
| dish ratings | **yes**, 458 rows | `dish_ratings`: one row per rater, dish, day |
| rater ids on dish ratings | **yes** | one id per browser, in `raters` |
| votes per day, per side | **yes** | `votes`, one row per device per day |
| side scores, 1 to 5 | **yes**, from today | `side_scores`, one row per device per day |
| the same id on a vote, a side score and a dish rating | **yes**, from today | one column, `person`, in all three; older rows keep the old value so they stay readable, but they cannot be joined across tables |
| dish jobs (main, starch, veg, sauce) | **no** | needs one human tag per dish |
| menu line-up per day, per side | **yes** | `menu_days`, `menu_dishes` |
| enough side scores to fit Part A | **no** | collected from today; one per person per day |

So Part A cannot be computed with confidence yet, and Part B has nothing to
match. The dish ratings alone are enough to rank dishes, not to fit jobs, pairs
or person effects. Nothing in this file is built. When the data is there, Part A
is built first and Part B is fitted to it.
