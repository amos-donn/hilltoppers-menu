# The side score model

## Why this exists

The poll used to be read one way: it told us which side gets more votes. That is
a measure of what people do, not of whether the food was good. A side can win
because it is familiar, because the queue is short, or because it is the default.

The target now is different. **The outcome is how good the side was**, 1 to 5,
said by the person who ate it, on the day they ate it. The question is not "how
many will choose Classic Kitchen" but "how good was Classic Kitchen, and why".

Side visits stay in the data as a label. They never enter the model as an
outcome. A vote tells us who ate where, so the score can be attached to the
right kitchen; it is not a thing to predict.

Two small numbers come out of the label, and only these:

- how many people took the tip,
- how followers rated their meal against everyone else.

## The unit of the data

One side score is one row:

| field | meaning |
| --- | --- |
| `day` | the school day, America/New_York |
| `device` | the same random string the vote uses; no name, no email |
| `side` | `classicKitchen` or `globalFare`, taken from the person's vote |
| `score` | a whole number, 1 to 5 |
| `updated_at` | when they last set it; a change the same day replaces it |

The vote row (`votes`) and the score row (`side_scores`) are keyed the same way,
`(day, device)`. Deleting the vote deletes the score. Switching sides drops the
score, because the answer was about the other kitchen.

There is a person label on each row too: the rater id from the menu page is a
different string from the vote device. Where the two cannot be joined, the
person effect is estimated from the dish ratings only, and the side score is
used without a person offset. That limit is stated again in the fit section.

## The layers

Every layer is part of one fit. There is no training step per layer, and no
number that is learned and then frozen while the next one is learned.

### 1. Person effect

Some people are hard graders. If a person gives 2s to food they liked, their
score for Classic Kitchen drags the side down for reasons that have nothing to
do with the kitchen.

Each person is centred on their own average: their mean score across every side
they have scored (and their dish ratings, where the ids join). What is modelled
is the residual, `score - person mean`, not the raw score.

With few scores a person's mean is not trusted. It is pulled toward the grand
mean with weight `n / (n + 2)`: a person with one score barely moves, a person
with ten is used almost as given.

### 2. Dish score

One number per dish, learned from **all** of that dish's ratings across all
days, not just the day it was served. A dish that is always liked is a good
dish, and a day where it appears should expect a higher side score.

The dish score is pulled down when a dish has few ratings, by weight
`n / (n + 3)`, the same rule the menu page already uses to rank dishes.

Dish scores here come from the menu page's dish ratings (see "What exists
today"), not from the side score. They are a predictor of the side score, not a
part of it.

### 3. Role

Every dish is tagged with one job on its line:

- `main` — the thing the meal is built around,
- `starch` — rice, noodles, potato, bread,
- `veg` — a vegetable side or salad,
- `sauce` — a sauce, dressing or garnish.

Two `main` dishes on one line lower the expected score: the line is heavy and
repetitive. A `main` and a `veg` do not. A line with no `main` lowers it too.
Role enters as an indicator per dish plus a penalty for repeated roles, so it
can be read as "this line has two mains" and not only as "this line is bad".

Roles are a human tag, one per dish, kept with the dish name. They are not
learned; they are an input.

### 4. Composition

What layers 1 to 3 do not explain goes to pairs:

- **pairs of dishes** — this chicken with this rice is better or worse than the
  two dishes alone would say,
- **pairs of roles** — `main` + `starch` on one line is a different meal from
  `main` + `veg`.

A pair is only estimated from **repeats across people, not across days**. Ten
side scores from ten people on one day are enough to judge that combination:
each person is one independent look at the same line. Days are not needed to
repeat, which matters because the menu rarely repeats a whole line.

Every pair is pulled hard toward zero until it has evidence, with weight
`n / (n + 5)` on the pair term. With two people on a line the pair moves by a
few hundredths at most; the layer is there to be found when a line has been
served many times, not to fit noise.

### How they fit together

One number per dish, one per role, one per dish pair, one per role pair, one per
person, and one grand mean. For a side score `y` by person `p` on day `d` for
side `s`:

```
expected = grand mean
         + person offset(p)
         + mean of dish scores on the line of s on d
         + role terms for that line
         + pair terms for that line

residual = y - expected
```

The fit minimises the squared residuals with a pull toward zero on every term
(the weights above are the strength of that pull). It is one least-squares fit
over all rows, run **nightly after the poll closes**, so a score given at 1pm
never sits in a half-fitted model. Nothing ships from the fit until it has been
scored on held-out days.

## What exists today, and what does not

| data | today | note |
| --- | --- | --- |
| dish ratings | **yes**, 458 rows | `dish_ratings`: one row per rater, dish, day |
| rater ids on dish ratings | **yes** | `raters`/`rater_writes`, one id per browser |
| votes per day, per side | **yes** | `votes`, one row per device per day |
| side scores, 1 to 5 | **yes, new** | `side_scores`; only from the day this ships |
| the same id on a vote and on a dish rating | **no** | two different strings; the join is not there |
| dish roles (main, starch, veg, sauce) | **no** | needs a human tag per dish |
| menu line-up per day, per side | **yes** | `menu_days`, `menu_dishes` |
| enough side scores to fit layers 1 to 4 | **no** | a handful of days, one side score per person per day |

So today the only fittable model is layer 2, on dish ratings alone. The side
score is being collected now for the rest. The 458 dish rating rows are enough
to rank dishes, not enough to fit roles, pairs or person effects on sides.

## Evaluation plan

**Held-out days.** Split the side-score days by date, not at random. The last
five days are never used in the fit; they are the test set. A random split
leaks: two people on the same day share the same line-up, so a random split
puts the same meal on both sides of the line.

**Reported apart.** Two numbers, never one:

- **Seen line-ups** — a day whose line-up (the set of dishes) was in the
  training days. This is the number to compare against the old 92%.
- **Unseen line-ups** — a day whose line-up never appeared in training. This is
  the honest test of a new menu.

**The 92% claim.** That number was measured on line-ups the model had seen. It
may be repeated only with the words "seen line-ups". It is not a claim about a
menu nobody has served yet.

**Unseen days must say they are unseen.** When the page shows a prediction for
a line-up with no training days behind it, the text says so: the number is the
bare dishes-and-roles expectation, with no pair terms and no history. No
confidence word is allowed on it.

**Follower measure.** Two numbers, reported with the score, not instead of it:

- **take-up**: how many people saw a tip and voted for the side it named,
  over how many saw it,
- **followers against everyone**: the mean side score of the people who took
  the tip, next to the mean of the people who did not, on the same days.

If followers score no better than the rest, the tip is not working, whatever
its hit rate on votes says.

**Sample floor.** No number is reported from fewer than 20 side scores. Under
that, the page says the model is not ready and gives the count, as it does
today for votes.
