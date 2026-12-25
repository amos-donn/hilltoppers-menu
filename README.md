# Hilltoppers Menu

Standalone menu page for Saint Johnsbury Academy dining — designed for GitHub Pages hosting and iframe embedding.

## Live

**GitHub Pages:** https://amos-donn.github.io/hilltoppers-menu/

**Lunch poll:** https://amos-donn.github.io/hilltoppers-menu/polls

## Features

- **Three dining periods:** Breakfast, Lunch, Dinner
- **Two kitchen stations:** Global Fare, Classic Kitchen — always side by side, including in a narrow iframe
- **Four static sections below them:** Soupside, Sauce + Stone, Greens, Sandwich — the same every day, in one row, behind a divider and the note "These foods are static — they don't change day-to-day." They are listed in `STATIC_SECTIONS` in `index.html` rather than read from the daily feed, and are rateable like any other dish. They are shown without a source link, since the dining site does not list them. They are a lunch and dinner fixture, so the breakfast menu leaves them (and the divider and note) out entirely; switching to Lunch or Dinner brings them back. This holds in the embedded widget and on the site, since both render from the same code.
- **Always visible:** no dropdown or collapse control; the widget renders its content directly
- **Day navigation:** step through published menu dates with the arrows next to the Menu Website link
- **Source links:** every dish links to the day it is served on, on the original dining site
- **Star ratings:** each dish shows its average rating under its title as read-only stars; the rating row is a button that opens a dialog to rate it
- **Confirm-before-save:** the dialog previews a value as you hover or focus a star, keeps Save disabled until you pick one, and lets Cancel, Escape, or an outside click discard without saving
- **Shared ratings:** once the Worker URL is set, ratings are shared between everyone rather than stored per browser
- **Menu and dashboard as tabs:** `index.html` puts the widget and the ratings dashboard behind a Menu/Dashboard tab bar, so each gets the full page rather than sharing it side by side. Both panes stay in the DOM, so switching is instant. The tab writes a hash (`#menu`, `#dashboard`) and the dashboard keeps its filters in that hash (`#dashboard?scope=today&period=lunch`), so a reload, a bookmark, a shared link or Back all land on the same view. On the site the menu tab is centred, wider than the narrow embed card, and laid out to fit the whole menu on one screen — the four static sections sit on a single row and the surrounding spacing is trimmed — so the page does not scroll at a normal window height; the embed keeps the widget's own 360px measure and spacing.

The dashboard is a capped 1180px measure, so the charts (drawn on small SVG viewBoxes) are not stretched far beyond their drawing size. It has a scope toggle (all-time, or a single day chosen with a date picker) and a meal filter; five headline figures (ratings, dishes rated, rater IDs, average, and the scope's top-rated dish) drawn as one compact strip rather than five loose cards; and, behind a **Sections, trends & share** disclosure that is collapsed by default and remembers its open state in the hash, a row of per-section cards — the two daily kitchens and one featured static section (Sauce + Stone) on the first row, then Soupside, Greens and Sandwich — each with an all-time/day table and a trend graph that opens across the row and two donuts (share of ratings by section, and by meal); a ranked table with a search box and a sort control (average, lowest first, number of ratings, name) whose rows carry a **Rate** button that opens the rating dialog on the menu tab, and expand into the individual ratings behind the average plus a rating-over-time chart; and a ratings-per-day histogram with its own meal and category filters, which apply to that graph only. The dashboard refreshes itself every 30 seconds while it is visible, silently, and keeps its last good data if a poll fails. The old standalone `dashboard.html` is now a redirect to the site root, kept only so an old bookmark or link still lands somewhere.
- **Site chrome:** a mark in the top-right — the logo (also the favicon) beside "Menu Ratings", with "menu / alt - a hilltoppers/alt project" beneath it.
- **One page, two shapes:** embedded in the extension iframe (detected from the `host`/`session` params) the page is the widget alone — the tab bar and the dashboard pane are hidden, and the widget's footer keeps its "View stats" link, which opens the site's dashboard tab in a new tab.
- **Live data:** the menu and the ratings refresh on their own, and again the moment the tab regains focus. Every day's menu, with its nutrition, allergens and ingredients, comes from `menu-all.json` served by the Worker from KV (the Pages copy is the fallback), so no database read is needed to show it. Ratings still come from the Worker, and a refused rating read says so on screen instead of showing a score.
- **Iframe-safe:** all styles inline, no external dependencies

## How updates reach users

The menu is a static file on Pages. D1 keeps the ratings only.

1. **The Worker's five-minute cron** (`worker/src/menu-source.ts`, on minutes ending in 2 or 7 of its every-minute trigger) reads the dining source itself, parses the same dishes, nutrition, labels and ingredients as `scripts/fetch-menu.mjs`, and publishes `menu-all.json` and `menu-build.json` to KV. That is the live menu now: GitHub's scheduler dropped almost every scheduled run of the old update workflow, which left the menu a day old.
2. **`scripts/fetch-menu.mjs`** and **`.github/workflows/update-menu.yml`** remain as a manual or push-triggered fallback. They read the dining site, write the one-day `menu.json` and build the Pages copy of `menu-all.json` (`scripts/build-menu-static.mjs`), and commit when they changed. Every run also writes `menu-build.json`, the UTC time of the build (committed with a menu change, or every three hours).
3. **The Worker's own cron** copies the published day into D1 (`menu_dishes`, `menu_days`) once per date (minutes ending in 4 or 9), from the KV state rather than Pages, with the full sync and archive replay at `15 5` and `15 15`. D1's copy serves other callers; no page reads it: the menu must not need the database, because a refused read used to blank the site.
4. **`index.html`** and **`polls.html`** read the Worker's `/menu-all.json` (served from KV, never D1) for the day, the dishes and the nutrition, with the Pages `menu-all.json` and `menu.json` as fallbacks; they poll while visible and re-read on focus, visibility change and reconnect.

## Keeping updates fast

The widget can only be as current as the file it reads, so the schedule matters:

- The Worker's own cron sets the floor on update latency. Five minutes is the shortest interval the free plan allows, and the Worker is not subject to GitHub's dropped scheduled runs.
- The GitHub workflow's schedule is only a fallback; it can lag a day or more when GitHub drops the `*/5` runs.
- GitHub Pages caches assets for a few minutes. The widget revalidates on every poll, so it picks up a new `menu.json` as soon as Pages serves it.

**GitHub Pages must be configured to serve from the repository root (`/`).** If Pages is set to a branch folder such as `/docs`, every build fails and the site keeps serving stale content — which is indistinguishable from "the menu never updates".

## Ratings backend

Ratings need shared storage, so they live in a Cloudflare Worker with a D1 database. The widget works without it (falling back to ratings stored in that browser) and switches to shared ratings as soon as the Worker URL is set.

```
worker/
  schema.sql          ratings: dishes, dish_days, dish_stations, dish_periods, dish_ratings, rater_writes
                      menu:    menu_dishes, menu_days
                      cache:   snapshot_cache, cache_state
                      beta:    leaderboard_cache
  src/ratings.ts      the ratings API: read, rate, catalogue
  src/snapshots.ts    the page numbers, built once and read as one row
  src/cache.ts        the snapshot cache, its dirty flag and its `asOf`
  src/shared.ts       tables, station/meal names, the day window
  src/menu.ts         the menu API: one day, the date list, stats, and the store
  src/sync.ts         reads the public menu file (and the archive) into D1
  src/bt.ts           the Bradley–Terry fit, on its own so it can be tested
  src/leaderboard.ts  the dish-strength endpoint and its cache
  src/http.ts         CORS + JSON helpers
  src/index.ts        entry point and cron
  src/ratings.test.ts ratings tests, run against a real D1 database
  src/read-cost.test.ts  asserts what each read route costs
  src/menu.test.ts    menu tests, same way
  wrangler.toml       Worker + D1 binding + crons
```

### The menu build

`worker/src/menu-source.ts` builds the live menu on the five-minute offset cron. It reads the dining source's default page for the date and meal ids, then each meal's page, reusing the default page when it is one of the meals. It parses the same two serving lines and the same dish detail as `scripts/fetch-menu.mjs` (only the station sections are scanned, which keeps the work inside the free plan's CPU budget). When the source page says no menu is available for the date (zero menu identifiers, no courses or recipes, and the source's no-menu message), that date is recorded in `closedDays` in `menu-all.json` and no day, dish or menu is invented. The result is merged into the all-days `menu-all.json` in KV (`menu:all`), newest day wins, and a `menu-build.json` stamp (`menu:build`) is written on every successful run. A small state key (`menu:state`) lets an idle tick skip rewriting the 300 KB file. A failed source read leaves the last good file and stamp alone.

`GET /menu-all.json` and `GET /menu-build.json` serve those KV keys with open CORS and no D1 access, so a spent read quota cannot take the menu down. `worker/src/sync.ts` copies the published day into D1 once per date (from `menu:state`, with the Pages `menu.json` only as a fallback) and still does its full sync and archive replay twice a day for `/api/menu/*`; no page depends on it. The status tick reads the Worker's menu files in-process because Cloudflare refuses a Worker's fetch to its own `workers.dev` hostname (error 1042).

### The menu store

`menu_dishes` holds one row per dish, keyed by the source's own dish id (the GUID in `data-recipe-identifier`) — **never by name**, so a renamed dish updates its row and does not orphan anything. Each row carries the name, section, portion text, nutrition rows (`[label, value, %DV]`), label ids and names, the ingredient list, and `first_seen`/`last_seen`.

`menu_days` holds one row per served day: the ordered dish ids per meal and station, as JSON. A day is rebuilt from those ids, so the widget's day arrows keep working. The `station`/`meal` columns on a dish record the last place it was served; the day payload is the record of what was where.

### Menu endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/menu/day?date=&offset=` | One day's menu with every dish's detail, in a single response. `date` defaults to the caller's local day. `since=<stamp>` answers `{unchanged:true}` when that day is already current. |
| `GET` | `/api/menu/days` | Every stored date, ascending — what the day arrows step through |
| `GET` | `/api/menu/stats` | Dish and day counts, so a sync can be checked from outside |

There is no write endpoint. `menu_dishes` and `menu_days` are written by the Worker's cron from the public file, so nothing outside the Worker can write the menu, and there is no token to leak.

A day is one row, so one sync costs a handful of writes rather than one per dish per day — far below the free tier's 100,000 writes a day. Reads: one row plus one `IN` query per day request.

### Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/ratings?dishes=a,b` | Count, average, and (with `X-Person-ID`) the caller's own rating. Today by default — a first load must not read across all days — with `date=&offset=` naming the day, and `scope=all` for the lifetime figure (the history view) |
| `POST` | `/api/ratings` | Record a rating; body `{ "dish": "...", "rating": 1-5 }` |
| `DELETE` | `/api/ratings` | Remove the caller's own rating; body `{ "dish": "..." }` |
| `POST` | `/api/dishes/catalog` | Record the dishes served on a day; body `{ "date": "...", "dishes": [...] }`, optionally grouped by station as `"stations": { "Global Fare": [...], "Classic Kitchen": [...] }` and by meal as `"periods": { "breakfast": [...], "lunch": [...], "dinner": [...] }` |
| `GET` | `/api/dishes` | The whole catalogue with ratings, for inspection. `scope=today` narrows it to dishes served on the request's day; `period=breakfast\|lunch\|dinner` narrows it to a meal (that day's meal when combined with `scope=today`, any day's otherwise) |
| `GET` | `/api/stats` | Totals plus a per-station and per-meal breakdown, for the dashboard |
| `GET` | `/api/ratings/history` | Per-minute rating history for one dish (`?dish=`), one station (`?station=`) or one meal (`?period=`), plus every individual rating for a dish |
| `GET` | `/api/ratings/daily` | How many ratings were cast on each day, for the dashboard's volume histogram. Fills the quiet days with zero between the first and last rated day. `period=breakfast\|lunch\|dinner` and `category=<station or static section>` narrow it |
| `POST` | `/api/votes` | One lunch vote for the school's current day; header `X-Device-ID`, body `{ "side": "classicKitchen" \| "globalFare" }`. One row per device per day, so a change replaces the vote |
| `GET` | `/api/votes/day?date=` | That day's split, shares and the caller's own vote (with `X-Device-ID`), plus whether the poll is open and why not. `date` defaults to the school's day |
| `GET` | `/api/votes/history` | Every day with votes, with its split and shares, for the offline backtest |
| `GET` | `/api/leaderboard?date=&offset=&k=` | **BETA.** Dish strengths from a Bradley–Terry fit of the star ratings, with a 95% interval, a weight and a comparison count per dish, plus today's lunch against the average lunch. `k` (default `PRIOR_K`, 3) recomputes with another prior and is there for checking, not for the page. Cached in D1 per `k`; read-only |

### The lunch poll (`/polls`)

The poll asks one question — "Which did you get today?" — and stores one vote per
device per day in the `votes` table (`day`, `device`, `side`, `created_at`,
`updated_at`, `changes`). The device is a random string the page keeps in local
storage; there is no login and nothing personal. A second vote from the same
device replaces the row, so a person never counts twice, and `changes` caps how
often one device may flip (20 a day) so a script cannot spin the ballot.

The window is the school day in America/New_York, decided on the server, never
by the caller: it opens when the day's menu is in `menu_days` (the same signal
the widget uses) and closes at the end of that day. A vote for any other day is
refused, and a closed day can only be read.

The page reads the same menu feed as the widget for the two lineups, so a voter
sees what each side serves before picking. New page, standalone; it does not
touch `index.html`.

The prediction (which side is more likely to be most chosen, from the food
information of past winners) **is not shipped**. `scripts/backtest-votes.mjs`
replays the vote days from earlier days only and prints hit rate, log loss and
calibration; it fits a logistic model on each side's past dish record. Until 14
days carry at least 3 votes the API reports `prediction.ready: false` and the
page says the prediction is not ready yet. Do not put a pick on the page before
that backtest beats a coin flip.

The old rater-side proxy (which side a person rated) is not used: it was measured
at a 50% hit rate against a coin flip, i.e. no skill.

### Dish strength (BETA)

There are no head-to-head votes, so the comparisons are made from the stars people already give. If one rater scored two dishes, the higher score is a win; equal scores are a draw (half a win each). A pair from the same meal on the same day counts double, the same day at another meal counts 1.5, and every pair fades with age on a 90-day half-life.

The fit is Bradley–Terry: P(A beats B) = sA / (sA + sB), fitted by maximum likelihood on log-strengths with the usual MM iteration and half-stepping to keep it steady. The scale is anchored by the geometric mean of the strengths, held at 1, so 1.00 is a typical dish and 1.25 wins about 56% of the time against it. A dish that wins every comparison (or loses every one) has no finite estimate; it is capped at 54.6 (0.018) with a very wide interval, and the comparison minimum hides it anyway.

Each dish carries a 95% interval from the fit's information matrix and the number of comparisons behind it. Dishes under `MIN_COMPARISONS` (5) are left out of the table and counted in a note, so two ratings cannot outrank sixty. When the top dish's interval still overlaps the middle of the table, the response says `separated: false` and the page greys the table and says the order is not a confident one.

**How ratings count.** A dish with four ratings and one with forty are not equally known, so the fit uses a prior, not a multiplier:

1. Each comparison is weighted by the confidence of both dishes in it, `n/(n+k)`, so a pair where one dish is barely known counts for little.
2. Each fitted strength is pulled toward the mean by the same `n/(n+k)`. A dish with many raters keeps almost all of its fitted strength; a dish with a few loses most of it.

`k` is `PRIOR_K` in `worker/src/leaderboard.ts`, 3 raters. It is small on purpose: with `k = 5` on this data set the order starts to follow how many raters a dish has, which is not what the table is for. Strength is never multiplied by a rating count, so a popular bad dish does not climb — it only gets a narrower interval.

The same weight is a column in the table, and it is also each dish's weight in the lunch line: the weighted mean log-strength of the dishes served at lunch that day, against the average (median) lunch in the history. A 40-rating dish therefore moves the day's number more than a 2-rating dish.

The fit runs in the Worker and is cached in `leaderboard_cache`. The cron rebuilds it at the fixed times (before school, lunch, after lunch, evening — UTC 10, 15, 17 and 23), so a page view costs one row, not a refit. The reply carries `asOf` and says whether the fit is older than the freshness window. It never writes to `dish_ratings`.

### The page cache (why a view reads one row)

D1 counts **rows read** against the free plan's daily limit, and a page view used to aggregate `dish_ratings` itself: the statistics block read about 4,000 rows and the dish list about 4,950. One busy day reached 5.08 million rows against the 5 million limit and every ratings route returned 503.

So the numbers moved to the cron. One pass loads the ratings and builds every page-shaped answer, and a read route fetches one row from `snapshot_cache`:

| Route | Rows read |
| --- | --- |
| `GET /api/stats` | 1 (`stats:<date>:<offset>`)
| `GET /api/dishes` | 1 (one bundle holding every meal)
| `GET /api/ratings` | 1 (today's bundle) + the caller's own rows, by person index; `scope=all` reads the all-time bundle instead, and only when asked
| `GET /api/ratings/daily` | 1 (one bundle holding every filter)
| `GET /api/ratings/history?station=|period=` | 1 (one timeline bundle)
| `GET /api/ratings/history?dish=` | that dish's own rows (index lookup), at most 500 for the list
| `GET /api/leaderboard` | 1

**Today first, history on the click.** A first page load asks only for the reader's day: today's dish ratings, today's vote, today's side scores. The all-time dish ranking waits for the All-time tab, the strength table is fetched once and kept for the session, and the volume graph is fetched once per session. A failed read may retry; a read that succeeded is not repeated on a page view.

What the routes do not do any more:

- They never scan `dish_ratings`. A statement that touches it is bounded by one dish, one person, or a `LIMIT`. `src/read-cost.test.ts` enforces this and prints the statement count per route.
- They never run schema DDL: `ensureRatingsSchema` and the `dish_stations` / `dish_periods` checks run once per isolate, not per request.

**Freshness.** A write (a rating, a vote, a catalogue) stamps `cache_state.dirty_at`, one row. The five-minute cron rebuilds only when that stamp is newer than the last build, and at most once every ten minutes; a tick with nothing to do reads one row. The fixed hours (UTC 10, 15, 17, 23 — before school, lunch, after lunch, evening) always rebuild, including the strength fit. A rebuild is one pass over the ratings: about 30 statements, one full ratings read, and a handful of rows written.

Every cached reply carries `asOf`, `ageSeconds` and `stale`, so an old number says how old it is instead of pretending to be live, and `Cache-Control: public, max-age=60` so one page view cannot buy the same rows twice.

A key that is missing (the first view of a day, or a caller outside Vermont's two offsets) is computed once and stored, then refreshed with the rest.

### The day's read budget (the guard)

On 9 December 2026 the allowance ran out again at about 12:05 UTC, and the poll was the reason: `/api/votes/day` counted every day's votes to say whether the prediction was ready (90 days × 120 votes) and grouped every vote ever cast to count one person's right calls (36,000 rows). One page load read about 47,000 rows, and the five-minute status tick called the same route.

Both reads now come from KV: the cron keeps a map of one entry per closed day, and a closed day cannot change because a vote is only accepted for the school's today. The same map answers `/api/votes/history`. The people count reads a `voters` table (one row per person, filled by a trigger) instead of one row per person per day.

**The guard.** Every route that reads the database adds its rows to a counter in KV (`reads:v1:<UTC day>`, in the `STATUS_KV` namespace the status checks already use). At 4,000,000 rows — 80% of the allowance — the read routes answer from the last good page data, also in KV, with `showingEarlier: true`, and the pages say "Showing earlier data". Writes and votes keep working. The counter is per UTC day, so midnight is the reset, and the cron writes the new day's zero on its first tick.

`docs/d1-reads.md` has the audit: the rows each route reads, the arithmetic for 120 voters a day, and the total (about 276,000 rows a day, 5.5% of the limit).

### Scopes and timezones

`/api/stats` and `/api/dishes` answer twice: all-time, and restricted to a single day. The day is not the UTC day. Callers pass `date=YYYY-MM-DD&offset=<getTimezoneOffset()>` — the dashboard sends its own calendar date and offset — because the hall is in Vermont, and at 8pm Eastern the UTC date has already rolled over. Without the offset, a rating cast over dinner would land on tomorrow's menu. Ratings are stamped with `Date.now()`, so a day is a half-open window over `updated_at`; the history endpoint buckets with the same offset.

"Today" filters two different things on purpose: the dish list comes from `dish_days` (what the menu served), while the counts come from the `updated_at` window (what people rated). A dish that is on today's menu but unrated today stays listed at zero rather than disappearing, and a dish rated today but not served today does not appear.

### Dashboard drill-downs

`/api/ratings/history` returns a `timeline` (each minute's own average plus the running average up to that minute) and, for a dish, the itemised `ratings`. The running average is the one the charts plot: a single minute's average swings wildly over two or three ratings, while the running figure is what a reader means by the number having moved.

Points are bucketed by **minute**, not by day. A dish rated three times over dinner would otherwise be a single dot, which hides the only shape there is to see. Each point carries:

| Field | Meaning |
| --- | --- |
| `minute` | `YYYY-MM-DDTHH:MM` in the caller's timezone — the axis label |
| `day` | The calendar day that minute belongs to, so a chart can tell a gap of minutes from a gap of days |
| `at` | The start of that minute, as epoch ms — the x position, so the point sits under its label |
| `rawAt` | The latest real instant in the bucket; a bucket labelled `12:01` can hold a rating cast at `12:01:47` |
| `count`, `average` | That minute's own ratings |
| `running`, `runningCount` | The average and count up to and including that minute |

The dashboard spaces points by `at`, not by index, so the line leans where rating was brisk and stretches where it was quiet; it marks each day boundary with a divider, because a long gap and a short one look alike on a line. The chart falls back to even spacing and day labels if `at` is absent, so it still renders against an older Worker.

Rater ids are truncated to an eight-character prefix in that response. A full `X-Rater-ID` is a write credential — the API trusts it without proof, so anyone holding one can post as that browser — and the dashboard only needs to show that two raters were different.

A dish is keyed by its normalised name (`"  Scrambled   Eggs "` → `"scrambled eggs"`), so it keeps one rating history across every day it is served. Ratings are counted from the rows on each read, so a number shown is always current rather than a nightly roll-up. Re-rating replaces your previous rating; `DELETE` clears it and returns the dish to the community aggregate, or to "No ratings yet" if you were the last rater. It only ever removes the caller's own row, and it does not refund the daily write cap. `X-Rater-ID` is a random per-browser id, and writes are capped per rater per day.

### Deploying it

```bash
cd worker
npm install
npx wrangler d1 create hilltoppers-menu-ratings   # put the id in wrangler.toml
npx wrangler d1 execute hilltoppers-menu-ratings --config wrangler.toml --file=schema.sql --remote
npm run deploy
```

Then set `RATINGS_API` in `index.html` to the deployed Worker URL. That is the whole setup: the Worker creates its own tables on demand, and its five-minute cron fills them from `menu.json`. No secret, no token, nothing to add in the repository's settings.

The `dish_stations` table was added after the first deploy, and `dish_periods` after that. This Worker has no migration step and `wrangler deploy` does not apply `schema.sql`, so each is created on demand on the first catalogue call (and by `/api/stats`), which heals a database created before the per-side and per-meal breakdowns existed. `menu_dishes` and `menu_days` are created the same way, on the first menu request or ingest, so **no migration step is needed** — applying `schema.sql` by hand is only the cleanest option for a brand-new database.

Until the Worker is deployed, `/api/menu/*` 404s and the widget renders from `menu.json` — the full day, without nutrition. Deploy the Worker to restore the detail.

### Backfilling the menu history

The old 559 KB `menu.json` held 82 days of menus and every dish's nutrition. That content is saved in `scripts/archive/menu-history.json.gz`, which Pages serves next to the site. The Worker's cron replays it automatically the first time it finds `menu_days` empty, before it writes the file's day — no command to run.

The old file never stored the source dish id, so replayed days use a stable id derived from the dish name (`legacy-<slug>`). Days scraped from now on carry the real id.

A dish served on both stations counts toward both, so the per-station figures are a per-side view and can add up to more than the overall totals. The per-meal figures work the same way: a dish served at both lunch and dinner counts toward both. Each station carries a `dishes` count — the distinct rated dishes on that side.

The dashboard's cards are built from the two daily kitchens (`DAILY_STATIONS` in `index.html`), one featured static section (`FEATURED_SECTION`, currently Sauce + Stone) and the remaining static sections (`OTHER_SECTIONS`, derived from the menu's own section list): the kitchens and the featured section on the first row, the rest on a second. The meal periods get no card — they are the selector above. A static section is not a daily station, so it is matched by its exact catalogued name and its card carries the same all-time/today table as a kitchen, minus the `dishes` column.

Because the meals are recorded only when the widget catalogues a dish, the dashboard's meal filter fills in from the moment this deploys forward. Ratings and dishes catalogued before it have no meal, so they appear only under "All meals" — nothing is lost, but the per-meal counts start lower than the overall ones and catch up as the menu is re-catalogued.

The dashboard and the Worker deploy separately, and Pages usually finishes first. Until the Worker catches up, the dashboard detects the older API (the `scope` marker on the dish listing) and shows "Waiting for the ratings backend to publish today's data" rather than rendering the whole catalogue as if it were today's menu.

The minute-bucketed history needs a Worker deploy to take effect. Until then the dashboard falls back to even spacing and day labels, so the graphs still render — they just are not yet drawn against real time.

The meal filter has the same catch-up rule: an older Worker ignores `period=` and answers with the whole catalogue, and sends no per-meal blocks in `/api/stats`. The dashboard detects that (a missing `periods` array) and falls back to the overall figures for the cards and to "all meals" for the list, so nothing breaks while Pages is ahead of the Worker.

The volume histogram and the category filter need `/api/ratings/daily`, so they too wait on a Worker deploy. Until then the histogram shows its "No ratings in range yet." placeholder rather than an empty chart, and the category picker still lists the stations and static sections but the counts behind it stay flat.

## Status page

`status.html` is served at `/status`. It opens with a wide state card — green "All systems operational", or the open incident in red — then one thin bar per UTC hour, twenty-four to a row, one row per day back to the menu archive (25 September 2026). Each row carries a tick or an alert mark, the day, and the day's uptime when checks were made ("92.3% uptime"). Above the rows are three downtime figures, each a percentage with the count behind it, or "No reports yet" when no check supports one. Below them is the incident list.

**There is no grey.** A day is green when no incident was recorded on it, amber when a check was slow or answered with nothing, and red when a check failed or an incident covered the hour. Slow means real and repeated: a check over five seconds counts only when two of them share the hour, or the second sample of a route rose. One slow answer is a cold start, and the hour stays green. A day with no checks shows no percentage: the percentage comes only from real checks. One line under the card says it once: "Before 9 December 2026 we did not check every hour. A green day means no incident was recorded." An hour that has not happened yet is drawn empty, never green.

Eighteen checks are aimed at every five minutes: the four pages (`/`, `/polls`, `/status`, `/dashboard.html`, each with the markers that mean it is the real page and not an empty shell), `GET /api/health` (a `SELECT 1`, no rows), `GET /api/stats`, `/api/dishes?scope=all`, `/api/ratings?scope=all`, `/api/votes/day?date=…`, `/api/side-scores/day?date=…`, `/api/menu/day?date=…`, `/api/leaderboard`, with `/api/stats` and `/api/leaderboard` sampled a second time three seconds later. Then three checks that read the menu and ratings files: **menu fresh** (the Worker's `menu-all.json` from KV holds today with lunch on both lines), **build fresh** (the Worker build writes `menu-build.json` on every run, so a run that found no new data is healthy; the stamp is late after 26 hours, and while no stamp exists the update workflow's own last run decides the same way; only if neither answers does the menu file's own date stand, and that is late only once a Monday-to-Friday day has begun since it was written, so a weekend with no new menu is not a broken build) and **ratings present** (`/api/dishes?scope=all` carries at least one dish score), plus **page scripts** (`status-banner.js` and `status.html` ask for the same `status-lib.js` version the file reports, and `resize.js` answers). A check that times out is recorded as failed with its reason, and a failure is looked at once more a minute later before it can open an incident.

**The checks run in the Worker, on the `*/5` tick that was already there** (`worker/src/status.ts`). The list lives in `scripts/status-lib.js`, so the Worker, the page and the Action all read the same eighteen checks by name — there is no second set to drift. The tick calls the Worker's own routes through `dispatch`, the same table a request uses, so a check that fails is a route that would fail for a visitor. The result goes to one key (`status`) in the `STATUS_KV` namespace, folded into the state with `advanceStatus`: only the run's hour and its day totals move, so a tick is cheap however much history the file holds, and the hourly bars back to 25 September 2026 are carried forward untouched. On the first tick the state starts from `status-page.json` on the site, which is how the history moved into KV.

`GET /status.json` serves that key. It reads KV and **never the database**, so a spent D1 read quota cannot take the status page down with it — that outage is exactly what hid the incident before. It sends `Access-Control-Allow-Origin: *` and `Cache-Control: no-store`. No key from KV at all is a 404 on purpose, because the page then falls back to the copy on the site.

`scripts/check-status.mjs` still writes three files: `status-data.json` (the raw record, 40 days, compact), `status-page.json` (the small payload, and the fallback the page reads) and `status-now.json` (the banner's fallback). It uses only the automatic `GITHUB_TOKEN`: no secret, no API key, no paid plan, no retry loop.

**Every failure is classified from the recorded facts**: `site_down`, `page_down`, `worker_down`, `d1_read_limit` (the reply carries Cloudflare's free-tier read text), `d1_error` (any other database error, with the route's own message), `menu_stale`, `no_ratings`, and `slow` (over 5 s, and amber only when two share the hour or the trend catches it: never an incident). Each class carries one plain title and one plain sentence. When several routes fail in one run they become **one** incident for that part, not one per route. When any reply carries the free-tier text, the whole account is blocked, so the incident names the account and says the limit clears at 07:00 pm local time. At the daily menu rollover (the hall's midnight, 05:00Z in December) a saved menu that still holds the prior serving day and was fresh before the rollover makes `menu_stale` and the matching `/api/menu/day` `bad_shape` pending until 06:30Z, so they open no incident and stay out of the hour's failed and hard counts while the new day's scrape lands; the hour stays green. On a closure day the newest serving day can be several days back: pending also holds when every missing day in the gap is a weekend or recorded closed, when the gap is at most four days or the previous day is recorded closed, and only until the scrape's build stamp shows a scrape has landed. After the first scrape the normal rule decides. A menu still stale after 06:30Z, an unrecorded missing weekday, or one that was already stale stays a red incident; no other class is treated this way. When today is in `closedDays` (the source reported no menu), `menu-fresh`, `build-fresh` and the matching `/api/menu/day` pass with a closed detail, `notes.closed` records it, and the hour stays green; the menu and poll pages say lunch is not served today and show the newest day they have. A weekday with no menu and no closed record still fails as before, and a source fetch failure is still a failure.

A rising time on the second sample of the same route is an amber trend, not an incident. There is no route that reports D1 rows read — the Worker caches a leaderboard row but no read counter, and D1 exposes no runtime read count — so the trend is the only early warning the repo can give without an account key.

The page and every other page load `status-banner.js`. Both read the Worker's `/status.json` first — never the database — and fall back to `status-page.json` / `status-now.json` on this site only if that request fails. A red banner sits at the top while an incident is open. When the newest check is older than 45 minutes, the banner stays and carries one smaller line: "Checks stopped: last check 9:30 am". It is hidden only when the data is stale **and** nothing is open; a missing or broken file still leaves the page untouched.

**This no longer depends on GitHub's scheduler.** The status workflow had `*/15 * * * *` and GitHub's `schedule` event produced **zero** runs for it in two days; its `*/5` menu neighbour fired two or three times a day instead of 288. GitHub queues, delays and drops scheduled runs, and the interval cannot be fixed from inside the repo. So the schedule was removed from `status.yml` (a comment there says why) and the checks moved onto the Worker's own five-minute tick. `workflow_dispatch` and the push trigger stay, and `update-menu.yml` still calls the same job, so the GitHub path works as a second check when someone runs it.

Whatever the source, the page refuses to claim health from old data. Older than 45 minutes, the wide card says **"Checks stopped"** with the last check time — amber when nothing is open, red with the open incident and the same note when one is. There is no grey and no stale "All systems operational".

```bash
cd scripts && node --test   # includes the status tests
```

## Embedding

Use an iframe with the following sandbox configuration:

```html
<iframe
  src="https://amos-donn.github.io/hilltoppers-menu/"
  sandbox="allow-scripts allow-same-origin allow-popups"
  style="width: 360px; height: 600px; border: none; border-radius: 8px;"
  title="Dining Menu"
></iframe>
```

**Sandbox permissions:**
- `allow-scripts` — JavaScript for tab switching, day navigation and ratings
- `allow-same-origin` — fetch `menu.json` from the same origin, and talk to the ratings API
- `allow-popups` — open dish and source links in new tabs

### Height modes (Hilltoppers Toppings)

The extension can embed this page with either a fixed height or "Fit content".
Fit content needs the page to report its own height, which `resize.js` does.

When the extension loads the page it appends `?session=<id>&host=<origin>` to the
URL and posts a `context` message naming the chosen mode. `resize.js` replies
with `{channel: 'hilltoppers-topping-v1', session, type: 'resize', height}`
whenever the content size changes, and only while the mode is `content`. It
ignores context messages whose origin or session do not match, and stays silent
when the page is opened directly rather than embedded.

The height is measured from the `[data-topping-content]` wrapper on `<main>`, so
it reflects real content rather than the iframe viewport. Keep that attribute on
whatever element wraps the whole page, including any footer, and do not give it
`height: 100vh`, `min-height: 100%`, or a fixed scrolling height — any of those
would stop the frame from shrinking. The extension clamps reports to 120–10,000px
and keeps the fixed layout until a valid one arrives.

## Menu Data Format

`menu.json` is generated; edit it only by hand as a stopgap. It holds **today only**, with full detail — the ordered dishes per meal and station, and one record per served dish (nutrition, allergens, ingredients). The history lives in D1, and the Worker's cron reads this file to fill it. Structure:

```json
{
  "updatedAt": "ISO 8601 timestamp",
  "source": "menus.tenkites.com",
  "menuDate": "YYYY-MM-DD",
  "days": {
    "YYYY-MM-DD": {
      "breakfast": { "globalFare": [{ "id": "guid", "name": "Item 1" }], "classicKitchen": [] },
      "lunch": { ... },
      "dinner": { ... }
    }
  },
  "dishes": {
    "Item 1": {
      "id": "guid",
      "section": "Global Fare",
      "portion": "1 each per portion",
      "nutrients": [["Calories", "510 cal", "26%"]],
      "labels": [["50", "Vegetarian"]],
      "ingredients": ["Wheat Flour", "Water"]
    }
  }
}
```

**Notes:**
- One day, about 35 KB with the detail; it is D1's input and the fallback, not the record
- `dishes` is keyed by dish name (the widget's own key) and carries the source `id` inside; the cron joins the two
- An item is `{ id, name }`; the widget also still accepts a plain name string, which is what the reference feed publishes
- A missing or empty station shows "No item found" rather than breaking the layout

## Before this goes live

1. **Set the cron interval.** `.github/workflows/update-menu.yml` runs every 5 minutes. Shorten it if you want tighter latency; it is the single biggest lever on how fast a new menu reaches users.
2. **Keep the ratings Worker deployed.** `RATINGS_API` in `index.html` points at the deployed Worker (`https://hilltoppers-menu-ratings.amos-donn.workers.dev`). If that Worker is ever removed, clear `RATINGS_API` to fall back to per-browser ratings rather than leaving the widget pointing at a dead URL.
3. **Nothing to configure for the menu.** The Worker's cron reads the dining source itself, so there is no secret and no token anywhere. D1's copy fills from the published day and its archive replay runs twice a day; the pages read the Worker's public file.
4. **Confirm Pages serves from the repository root (`/`).**

## Development

```bash
node --test scripts/          # menu fetch + parsing (fixtures are checked in)
cd worker && npm test         # ratings API against a real D1 database
cd worker && npm run typecheck
```

## Styling

The page uses the Hilltoppers extension color scheme:

- Primary green: `#1a7f37`
- Light panel: `#fbfcff`
- Text: `#161b22`
- Muted text: `#7d8591`
- Subtle borders: `rgba(17, 17, 17, 0.12)`

All styles are inlined in `index.html` for maximum portability.

## License

MIT — part of the Hilltoppers project.
