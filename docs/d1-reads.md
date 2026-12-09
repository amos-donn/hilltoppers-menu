# Rows read from D1

The free plan allows **5,000,000 rows read a day**. It does not warn, and it does
not throttle: when the count is spent, every query answers

```
D1_ERROR: Requests to this database have exceeded the daily read limit of the free tier
```

On **9 December 2026** that happened at about 12:05 UTC. Every ratings route
answered 503 until midnight (19:00 in Vermont). The owner will not pay, so the
only fix is a day that cannot reach the limit: read less, and stop reading when
the counter says the day is nearly spent.

This file is the audit behind that. "Rows" always means rows the database read,
not rows the answer used: a `SELECT` that scans a table reads every row it
scanned, and that is what the plan charges.

## The load the arithmetic uses

120 voters a day. Each one:

- loads the menu page twice (once before lunch, once after),
- casts one vote,
- opens the leaderboard once.

The database holds a season of history in that model:

| Table | Rows |
| --- | --- |
| `votes` | 300 school days × 120 voters = **36,000** |
| `side_scores` | 300 days × 120 = **36,000** (one per vote at most) |
| `dish_ratings` | about **400** (each dish is rated by a few people) |
| `dishes` | about **390** (one per dish ever served) |
| `menu_days` | about **82** |
| `snapshot_cache` | about **20** (one row per page-shaped answer) |
| `voters` | **120** (one per person ever) |

The public pages read `/api/stats`, `/api/dishes?scope=today`,
`/api/ratings?dishes=…`, `/api/ratings/daily`, `/api/leaderboard` and, on the
poll page, `/api/votes/day`.

## Before: what each route read

Measured by reading the SQL each route runs.

| Route | Rows read | Why |
| --- | --- | --- |
| `GET /api/stats` | 1 | one `snapshot_cache` row |
| `GET /api/dishes?scope=today` | 1 | one `snapshot_cache` row |
| `GET /api/ratings?dishes=12` | 13 | one cached row + the caller's own 12 ratings |
| `GET /api/ratings/daily` | 1 | one cached row |
| `GET /api/ratings/history?dish=` | 41 | the dish's own rows (index, capped) |
| `GET /api/leaderboard` | 1 | one `leaderboard_cache` row |
| `GET /api/votes/day` | **47,143** | see below |
| `POST /api/votes` | **47,143** | the same `dayState()` call |
| `GET /api/votes/history` | **36,000** | `GROUP BY day, side` over every vote ever cast |
| `GET /api/side-scores/day` | 124 | the day's scores, indexed by day |
| `GET /api/menu/day` | 31 | one day + that day's 30 dishes |
| `GET /api/menu/stats` | 473 | three `COUNT(*)`, which scans both menu tables |

The poll route, in full:

```
menu is up                     1 row
today's split, GROUP BY side  120 rows   (today's votes)
"enough days to train on"     10,800 rows   (90 days × 120 votes, grouped)
the caller's own vote          1 row
the caller's own score         1 row
today's mean per side        120 rows
the caller's own 100 votes   100 rows
every closed day's counts    36,000 rows   (GROUP BY over the whole table)
                            ---------
                            47,143 rows per call
```

That one call is the outage. Two page loads and a vote cost 94,314 rows for a
single voter; 120 voters cost **11,317,680**. The 5-minute status tick calls the
same route, which is another 288 × 47,143 = **13,577,184** rows a day on its own,
and a rebuild read every vote row again, 144 times.

## After: what each route reads

| Route | Rows read | Why |
| --- | --- | --- |
| `GET /api/stats` | 1 | one cached row |
| `GET /api/dishes?scope=today` | 1 | one cached row |
| `GET /api/ratings?dishes=12` | 13 | one cached row + the caller's own ratings |
| `GET /api/ratings/daily` | 1 | one cached row |
| `GET /api/ratings/history?dish=` | 41 | the dish's own rows |
| `GET /api/leaderboard` | 1 | one cached row |
| `GET /api/votes/day` | **107** | today's rows only, and the closed days come from KV |
| `POST /api/votes` | **107** | today's rows only |
| `GET /api/votes/history` | **0** | every day's counts come from KV |
| `GET /api/side-scores/day` | 4 | the day's scores, indexed by day |
| `GET /api/menu/day` | 31 | one day + its dishes |
| `GET /api/menu/stats` | 473 | three `COUNT(*)` (status checks only) |

The poll route now:

```
menu is up                     1 row
today's split, GROUP BY side  120 rows   (today's votes, not the season's)
"enough days to train on"       0 rows   (KV: one entry per closed day)
the caller's own vote           1 row
the caller's own score          1 row
today's mean per side         120 rows
the caller's own 100 votes    100 rows
every closed day's counts       0 rows   (KV: the map the cron keeps)
                            ---------
                            107 rows per call
```

What changed:

1. **The "enough days" count comes from KV.** It looks at days, not votes, and
   it changes once a day at most. The cron counts it from a map of one entry per
   closed day and stores it.
2. **Closed days are a map in KV, not a query.** A vote is only accepted for
   the school's today, so a closed day's counts can never change. The cron keeps
   `day → {classicKitchen, globalFare}` in KV and re-reads only today and
   yesterday. Before the first run the map is made once from the whole table.
3. **`/api/votes/history` reads the same map**, so the dashboard's backtest no
   longer groups 36,000 rows.
4. **The people count reads `voters`, not `votes`.** One row per person, kept by
   a trigger, instead of one row per person per day on every rebuild.

## The day, totalled

| What | Rows per call | Calls a day | Rows a day |
| --- | --- | --- | --- |
| Menu page load (`ratings` 13 + `dishes` 1 + `stats` 1) | 15 | 120 | 1,800 |
| Poll page load (`votes/day` 107 + `ratings` 13) | 120 | 120 | 14,400 |
| One vote | 107 | 120 | 12,840 |
| Leaderboard view | 1 | 120 | 120 |
| Cron: 5-minute tick, 13 checks | 517 | 288 | 148,896 |
| Cron: snapshot rebuild (at most every 10 minutes) | 645 | 144 | 92,880 |
| Cron: strength fit, four times a day | 1,290 | 4 | 5,160 |
| **Total** | | | **276,096** |

**About 276,000 rows a day: 5.5% of the 5,000,000 allowance.** For comparison,
the same load before the fixes was about **30 million** rows a day.

The two biggest lines are the status tick and the rebuild, and both are fixed by
the cron's own schedule, not by traffic: 288 ticks and at most 144 rebuilds
whatever the number of voters. So an unusually busy lunch adds rows in the first
four lines only, at about 2,400 rows a day for every extra ten voters.

## The guard

The audit is a model, and the model can be wrong: a busy day, a page that polls,
a bug. So the Worker also counts what it reads, and stops calling the database
when the day is nearly spent.

- **The counter lives in Workers KV**, key `reads:v1:<YYYY-MM-DD>`, one key per
  UTC day. It is never in D1: the moment the allowance is spent, a counter row
  in D1 would be the first thing to fail.
- **Every route that reads the database adds its rows**, from the table above
  (`ROUTE_ROWS` in `src/budget.ts`). An unaudited route counts as ten rows.
- **The guard trips at 4,000,000 rows**: 80% of the allowance, which leaves
  1,000,000 rows of headroom.
- **Above the guard, read routes answer from KV** with the last good page data
  and a note: `showingEarlier: true`, with the moment it was computed and the
  reason. The pages show "Showing earlier data" in the line where they usually
  show the update time.
- **Writes and votes keep working.** The guard is a read limit. A vote is a
  write, and the poll stays open.
- **The reset is at 00:00 UTC**, through the cron that already runs: the key is
  per day, and the first tick of a new day writes today's key at zero. The
  previous keys expire after three days.
- **The KV writes stay inside the free plan.** A write per request would spend
  the 1,000 a day the plan allows on the counter alone, so the total is batched
  and written when it reaches 10,000 rows or after five minutes. The guard sits
  1,000,000 rows below the limit, far more than a batch can lose.

The last good data is written by the cron, not by a request: `refreshSnapshots`
copies today's page payloads into one KV value (`ratings:v1:earlier`), and the
strength fit adds its two boards at the fixed hours. It is written only when the
value changed, so a quiet hour costs no KV write.

## What the tests show

`worker/src/read-cost.test.ts` seeds a season of history (36,000 vote rows) and
counts the rows each route returns:

```
menu page load           5 rows
poll page load           4 rows
one vote                 5 rows
one leaderboard view     1 rows
```

The counts are small because the test's own day holds three votes and five
ratings; a real day holds 120 votes and a voter's own 100 rows, which is the 107
in the table above. The point of the test is that the season of history adds
nothing: before, the same call read 36,000 rows of it.

`worker/src/budget.test.ts` pins the guard:

- a normal day reads D1 and the count goes up,
- at 3,999,999 rows a read route still reads D1,
- at 4,000,000 rows a read route answers from KV and touches no D1 row at all
  (a database handle that throws on any access is passed in),
- a vote and a rating still write while the guard is up,
- the counter starts at zero on a new UTC day and is not overwritten.

## What it costs the owner

Nothing. No paid plan, no new binding, no secret, no token, no dashboard step:
the counter and the last good data use `STATUS_KV`, the KV namespace the status
checks already write. The only new thing the Worker writes to is a `voters`
table, which it creates itself on first use.
