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
  worth only as much as the marks behind it. The shrink is `n / (n + k)`, with
  its own `k`, and it is applied to the offset, not to the level's own mean:

  ```
  own       = the mean of that person's own marks, on this kind of mark
  adjusted  = population + (n / (n + k)) * (mark - own)
  ```

  With many marks this is `mark - own + population`: the habit comes out and the
  day's real level stays. With one or two marks it is very nearly the population
  level, so a stranger cannot invent a scale for themselves.
- **A person who has only ever marked one side is a special case.** Their level
  and that side's level cannot be separated from their marks alone: if they
  always ate Classic and always mark low, nothing in their marks says whether
  Classic is weak or they are strict. So their mark is worth **the population
  level**, and it is left out of that side's mean. It does not enter the
  population level either: they are a neutral presence, and the side keeps the
  number it would have had. Only a person with marks on both sides — or whose
  rated dishes appear on both — may carry a personal offset that shifts a side's
  number. That is the difference between a correction and a guess.

Both numeric terms then use adjusted marks, and nothing else about them changes:

- **mean side score (0.58)** is the mean of adjusted side scores, for that side
  on that day, from people who scored that side,
- **mean dish rating (0.30)** is the mean of adjusted dish marks on that line,
  from people who are known to have eaten that side that day. See the next
  section.

## A dish mark counts only when we know who ate the side

A dish on a line can be rated by anyone who taps it. On a busy day that is
hundreds of people, and many of them ate the other line. A mark like that says
what the dish looks like. It does not say how the meal went for the person who
ate it. If it counted, the 0.30 would measure how appealing a line's dishes
look, not how good the meal was: the tenders draw taps from people who ate
curry, and Classic gains on a signal that is meant to come from people who ate
Classic. That is popularity inside quality, under another name. The side score
at 0.58 is already defined as the people who ate the side, so the two terms
would disagree about who counts. A reader would get the wrong lunch from it.

So one rule holds the dish term:

- **A dish mark counts toward a side's dish term only when the same person, on
  the same day, is known to have eaten that side**: they gave a side score for
  that side, or their vote was for that side (`side_scores`, `votes`).
- **Every other mark still counts toward the dish's own belief, and Part B reads
  it there.** A mark with no known side is evidence about the dish. It is not
  evidence about which line ate better, because we do not know which line that
  person ate. So it never enters a side's line score.
- **`dishRating.n` is the count of marks from known eaters.** It is the `n` that
  the shrink `n / (n + k)` uses. The marks on the line that were dropped are
  reported beside it as `unattributed`, and they never enter the side's mean.

Nothing else about the term changes: the same weight of 0.30, the same shrink,
and the same centring rule on adjusted marks. A dish on both lines can still
count for both sides, but only from people who ate each side.

This is also why side scores and votes must exist before the dish term can say
anything: on a day with neither, no mark has a known side, so every line's dish
term is empty. That is correct, and the report prints it that way.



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
| mean **adjusted** dish rating on that side, from known eaters | **0.30** | Many more rows than side scores: every dish on the line can be rated. It sees individual dishes, which the side score cannot. It is still below the side score because a dish rating is about one plate, not the meal, and even from a known eater it is one dish out of the line. It counts a mark only from a person who is known to have eaten that side that day, so it cannot measure how appealing a line's dishes look to people who ate the other line. It rises from 0.24 to 0.30 because it now shares the score with only one measure of the meal and one measure of how secure that measure is, and because it is the many-rows signal that sees individual plates. |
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
   own `k`. The shrink is applied to the signal's distance from the centre of the
   other signals that day: a signal with three people behind it keeps only that
   share of its distance and is held near the rest, so it moves the line score
   by very little however loud it looks. A signal with plenty of evidence keeps
   its own level, and signals that already agree are unaffected by any `n`.
3. **Every signal is normalised to 0..1 before it is weighted**, and a test
   asserts each one's range. A term that can leave 0..1 cannot be weighted
   against the others.

What a line can say is also limited by which signals are present. The weighted
sum is divided by the whole weight, 1.00, not by the weight that is present, so a
line with no side scores cannot reach the ends of the scale. That is the `n` that
is never published: a line with fewer than 20 side scores gets a number and a
band, and the number is not shown as the line score.

### The numbers the code sets

These were left open above. The code sets them, and this table is the code.

| constant | value | why |
| --- | --- | --- |
| `CENTRING_K` | **8** | The marks show a median of 3 marks per person and 5.25 on average, so at 8 a typical person's own level counts about a third of the way and a regular with 20 marks counts most of the way. |
| `SIGNAL_K.sideScore` | **5** | One side score per person per day and few of them. At 5, three scores keep a little over a third of their distance from the rest. |
| `SIGNAL_K.dishRating` | **10** | Many more rows than side scores, so a line's dish mean needs more evidence before it is treated as its own level. It counts known eaters only, so it shrinks slower than the side score's 5 on a day when every mark has a known side. |
| `SIGNAL_K.voteShare` | **8** | Votes are the most numerous signal and the smallest weight. The shrink only keeps them from being loud on a thin day. |
| `SIGNAL_K.agreement` | **5** | Shares the side scores' `n`, with its own `k`. A split line needs more than one score to register as split. |
| `AGREEMENT_SCALE` | **2** | The widest spread a 1..5 mark can have is 2, so `sd / 2` lands the agreement term in 0..1. |
| band half width | **200 / √n** | One standard deviation on the Elo scale, divided by the square root of the evidence. The band is published as `n`; the width is drawn around the score and a test asserts that more evidence never widens it. |
| `DISH_MODEL.k0` | **0.25** | The largest one day can move a dish's number. A dish's number stays on 0..1, so a quarter is a visible step, not a rewrite. |
| `DISH_MODEL.halfAt` | **10** | A dish's step halves at ten marks: `k0 * 10 / (n + 10)`. The dish table's own prior is 3; 10 is used here because a dish is judged on comparisons, which are fewer than marks. |
| `DISH_MODEL.decayDays` | **90** | Old evidence fades by `exp(-days / 90)`. A dish served in September keeps about 40% of its distance from neutral by December. |
| `DISH_MODEL.standingScale` | **1** | One mark of standing maps to 0.73 on 0..1. A dish one mark better than the rest of its plate is a clear win, not a certainty. |
| `DISH_MODEL.jobK`, `pairK` | **5** | The spec already fixes the pair shrink at `n / (n + 5)`; a job uses the same. |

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
   much stands behind it. The band is reported as `n`, and it is drawn as
   `200 / √n` Elo points each side of the score: one standard deviation of the
   scale, divided by the root of the evidence. A test asserts that more evidence
   never gives a wider band.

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
- **A one-side rater cannot shift that side.** The same case, held exactly: add
  that person and neither side's number moves at all.
- **A dish mark from someone who did not eat that side must not move that side's
  line score.** Take a day where one person rates the dishes on the other line,
  with no side score and no vote. Neither line score moves at all. The mark still
  moves the dish's own belief for later days, and that is asserted too.
- **A dish mark from a known eater does count.** The same day, with that person's
  side score or vote for the side: the line score moves, and the dish term's `n`
  grows by their marks.
- **No dish mark reaches a side term** without a matching side score or vote row
  for that person and day. The test recounts the term's `n` from the input and
  asserts that counted plus `unattributed` is every mark on the line.

The code also holds these, because they are the same rules seen from another
side: the band is `n` and more evidence is never wider; side scores are centred
on side scores and dish marks on dish marks; a stuffed vote moves the line no
further than 0.04 allows; Part B gives the same answer with and without the
vote and side-score tables; and the entry point gives every side and every dish
its score, its band and its terms.

## From the weighted mean to the Elo scale

The weighted mean lands on a 0 to 1 scale. It is mapped to the Elo scale against
a running baseline:

```
z     = (weighted mean - running mean) / running spread
score = round(1500 + 200 * clamp(z, -1.5, 1.5))
```

So one standard deviation is 200 points, and the number is clamped to
1200 to 1800 so one strange day cannot put a line at 2000. The running mean and
spread come from every past day that has a label we may publish, so the score
says "better or worse than a usual day", which is what a reader wants, and not
"better or worse than an arbitrary fixed target". Until there is such a day the
scale is the middle of 0..1 with one standard deviation, and nothing is
published anyway: the sample floor is 20 side scores.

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

Part A is the label, so it does read the day it labels: the day's side scores,
dish marks and votes are the number. What Part A may **not** take from the day
is the fitting. The person levels, the running mean and spread, and the band are
all fitted on `day < d` and then applied to the day's marks. So the label and
the prediction meet at the same information boundary, and a mark added on day
`d` cannot change the levels, the scale or Part B's number for `d` — only the
label itself, which is what a new mark is supposed to move. A test asserts each
of those.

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

The step size, the decay and the comparison scale are in the table of constants
above (`DISH_MODEL`), next to Part A's.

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
  combination. A pair is judged by a person who rated both dishes on the same
  line on the same day.
- **What the data has.** Job tags: none, so every job term is zero and the model
  says so. Pairs: 141 dish pairs carry evidence in the present snapshot, each
  shrunk by `n / (n + 5)`, so their effect on a line is small and it is reported
  apart from the dish numbers.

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
| dish ratings | **yes**, 399 rows on the menu's days | `dish_ratings`: one row per rater, dish, day. 352 of them land on a lunch line |
| rater ids on dish ratings | **yes** | one id per browser, in `raters`; 76 people, 34 of them with marks on both sides |
| votes per day, per side | **yes** | `votes`, one row per device per day; **none** in the snapshot the model runs on |
| side scores, 1 to 5 | **yes**, from today | `side_scores`, one row per device per day; **none** in the snapshot |
| the same id on a vote, a side score and a dish rating | **yes**, from today | one column, `person`, in all three; older rows keep the old value so they stay readable, but they cannot be joined across tables |
| dish jobs (main, starch, veg, sauce) | **no** | needs one human tag per dish |
| menu line-up per day, per side | **yes** | `menu_days`, `menu_dishes` |
| enough side scores to fit Part A | **no** | collected from today; one per person per day |

So Part A cannot be published yet, and Part B has nothing to match. The dish
ratings alone are enough to rank dishes, not to fit jobs, pairs or person
effects. They also cannot feed the 0.30 dish term, because with no side score and
no vote no mark has a known side: the term is empty on every line, as the rule
above requires.

## Where the code is

The model is built, in plain JavaScript with no dependency that needs a key or
an account:

| file | what it holds |
| --- | --- |
| `scripts/model/centring.mjs` | the centring rule, `CENTRING_K`, one function both halves call |
| `scripts/model/part-a.mjs` | the weights, the signals, the shrink, the band, the Elo mapping |
| `scripts/model/part-b.mjs` | the dish belief, the jobs, the pairs, the head-to-head, the line |
| `scripts/model/tables.mjs` | the D1 shapes and the `day < d` bound every past read must pass |
| `scripts/model/index.mjs` | the entry point: `score(tables, day)` |
| `scripts/model/report.mjs` | the three checks and a day's terms, printed |
| `scripts/model/model.test.mjs` | the tests named above, written and run |
| `scripts/model/data/snapshot.json` | the marks, votes and side scores, captured from D1 on 2026-12-09 |

The menu comes from `scripts/archive/menu-history.json.gz`. No credential is
needed and none is used.

```bash
cd scripts && node --test model/model.test.mjs   # the named tests
node scripts/model/report.mjs                    # the three checks
node scripts/model/report.mjs --day 2026-11-20   # one day, every term
```

What the code prints today: the dish belief on 273 marks, 121 dishes and 141
pairs; and for the three checks, "not ready", because the snapshot holds no side
scores and no votes. That is the sample floor doing its job, not a missing
feature. The model is fitted on dish marks alone until side scores exist.
