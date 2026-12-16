# Repository notes for agents

Operational context that is not obvious from the code. See `README.md` for the
product and API docs.

## Layout

- `index.html` — the menu widget **and** the ratings dashboard: one page, two columns, with the widget on the left and the dashboard on the right. It is what GitHub Pages serves at the site root. Must stay iframe-safe — embedded in the extension it collapses to the widget alone (see *One page, two shapes* in `README.md`).
- `dashboard.html` — a redirect to the site root. The dashboard is now the right-hand column of `index.html`; this page only exists so an old bookmark or link still lands somewhere.
- `menu.json` — **generated**. Do not hand-edit. Produced by `.github/workflows/update-menu.yml` from the source dining site and changes several times a day. It holds **today only** (names, dish ids, station, meal); the record is D1 (see *The menu lives in D1* below).
- `menu-build.json` — **generated**. The UTC time the menu build ran, which is what the status check reads for freshness. The Worker's five-minute menu build writes its own copy to KV and serves it at `/menu-build.json`; `scripts/menu-build-stamp.mjs` writes the Pages/update-workflow copy.
- `worker/` — Cloudflare Worker + D1 ratings backend (see `README.md`). `src/menu-source.ts` builds the live menu from the dining source on minutes ending in 2 or 7 of the every-minute cron and serves `/menu-all.json` and `/menu-build.json` from KV.

## Never regress `menu.json`

It is regenerated on a schedule and moves several times a day. A branch built on
an older `menu.json` will revert the live menu to stale data on merge — the exact
problem this project exists to avoid. Before merging anything, confirm the branch
does not touch it:

```bash
git diff origin/main -- menu.json | wc -l   # must print 0
```

If a conflict ever involves `menu.json`, take `origin/main`'s version.

## Pushing and credentials

- Use `GITHUB_TOKEN` (platform-managed). Other token-like secrets in the
  environment are expired and ignored.
- The git remote has **no** token embedded. Push non-interactively by setting the
  URL for the command only, then restore it, and always disable the prompt —
  otherwise a failed auth hangs the shell on a username prompt:

```bash
git remote set-url origin "https://${GITHUB_TOKEN}@github.com/amos-donn/hilltoppers-menu.git"
GIT_TERMINAL_PROMPT=0 git push -u origin <branch>
git remote set-url origin "https://github.com/amos-donn/hilltoppers-menu.git"
```

- Never echo, print, or commit a token. There are none: the Worker holds no secret and the repo has no Actions secrets, so do not add one back.

## Reads read one row, never a scan

D1 counts rows read against a free daily limit, and the account hit it (5.08M
against 5M) when two routes aggregated `dish_ratings` per page view. So the page
numbers are built by the cron into `snapshot_cache` (see `src/snapshots.ts`) and
a read route fetches one row. Keep it that way:

- Do not add a query that aggregates `dish_ratings` to a read route. Add a
  snapshot key and rebuild it in `refreshSnapshots` instead.
- A statement that touches `dish_ratings` must be bounded: one dish, one person,
  or a `LIMIT`. `src/read-cost.test.ts` fails when this is broken and prints the
  statement count per route.
- Every cached reply carries `asOf`. Never serve a cached number without it.
- The rebuild cap is `MIN_REBUILD_MS` (10 minutes) and a rebuild must stay inside
  one invocation: bundles, not one row per filter.

## The menu is static; D1 keeps ratings only

`menu-all.json` holds every menu day: each day's meals, both serving lines, and every dish's nutrition, allergens, diet flags, ingredients and portion. The pages read the Worker's `/menu-all.json`, served from KV (`STATUS_KV`), never from D1; the Pages copy is the fallback. So a refused D1 read cannot blank them and the menu never waits on ratings.

- `worker/src/menu-source.ts` is the live menu build, on the Worker's every-minute cron at minutes ending in 2 or 7 (the status tick stays on minutes divisible by 5 and the once-a-day D1 sync on minutes ending in 4 or 9, so each fits the free plan's CPU budget; other minutes return at once). The single every-minute trigger keeps the account at 3 of its 5 free cron triggers. The D1 sync reads `menu:state` from KV, not Pages `menu.json`. It reads the dining source itself, parses like `scripts/fetch-menu.mjs`, merges today into the all-days file in KV and writes the build stamp every run. The GitHub workflow's schedule dropped most runs and is now only a fallback.
- `scripts/build-menu-static.mjs` rebuilds the Pages fallback from `scripts/archive/menu-history.json.gz` plus today's `menu.json`, and writes `menu-all.json` and `menu-all.json.gz`. Safe to run every day: newest day wins, no duplicate days, sorted by date. The update workflow runs it after the scrape.
- D1 (`RATINGS_DB`) keeps only the rows people write: votes, side scores and dish ratings. Nothing about the menu needs a database read.
- `/api/menu/*` and the `menu_dishes` / `menu_days` tables still exist unchanged for other callers. No page depends on them.
- A failed rating read must say "Ratings not available right now". Never fall back to a made-up or borrowed score or count.
- The stars are gated on the backend: the first rating read is the availability check (4 s deadline). Until it answers, and for the rest of the page load if it fails, the stars are grey, disabled, not focusable (`aria-disabled="true"`) and no tap writes. A failed save greys them at once; nothing retries in the background and nothing is queued. The poll page gates its vote and side-score controls the same way, each with its own plain line.
- Ratings are still keyed by dish name (the ratings tables were left alone). A rename therefore starts a new rating history for that dish; keep names as the source gives them.

## The dish strength table is read-only

`/api/leaderboard` is a BETA Bradley–Terry fit built from `dish_ratings`. It
never writes a rating; its only write is the `leaderboard_cache` row the cron
rebuilds at the fixed times. Two consequences for later changes:

- The fit is degenerate when a dish wins every comparison (or loses every one).
  Those are capped, with a very wide interval, rather than left to run away. Do
  not "fix" that by removing the cap; the plain algorithm does not settle.
- The comparison minimum (`MIN_COMPARISONS`) is what keeps a two-rating dish
  from topping a sixty-rating one. Keep it when changing the weights, and keep
  the "cannot separate yet" state: the page greys the table instead of pretending.
- Ratings count through a prior, never a multiplier. A dish's rater count n
  enters twice: as the weight of every comparison (`n/(n+k)` on both dishes) and
  as the shrink of its fitted strength toward 1.00 (`n/(n+k)`). Do not multiply a
  strength by its rating count, and keep the ordering by the bottom of the
  interval. `PRIOR_K` is 3; `?k=` exists to check another value, and the page
  never sends it.
- The `weight` column and the lunch weights are the same number (`n/(n+k)`, from
  `BtDish.confidence`). If one changes, the other must change with it, or the
  column stops explaining the lunch score.

## The Worker does not deploy with the PR

`wrangler deploy` is not part of the Pages workflow, and there are no Cloudflare
credentials in the dev environment. Merging a Worker change does **not** put it
live — the Worker must be deployed separately. GitHub Pages (the dashboard and
widget) does deploy on merge to `main`.

Because of this, the dashboard and the API can be out of step. The dashboard
detects an API that predates a field and degrades rather than showing wrong data
(see the `scope` marker on `/api/dishes`). Keep that property when adding fields.

## Tests

```bash
cd scripts && node --test        # menu parsing/serving
cd ../worker && npx vitest run   # API, against a real D1 via Miniflare
```

Miniflare accepts some SQL that the live D1 rejects, so a green suite is not proof
the queries work in production. When changing SQL, also exercise the deployed
Worker directly before trusting it.

The browser suites stub the API. A stub that ignores the request (query string,
body) will pass while the real call is malformed — that is how a dish drill-down
shipped sending an empty `dish=` and 400ing on the live site while the suite was
green. Make stubs validate what the real endpoint validates, and assert on the
parameters the code actually sends. Before trusting a green suite, drive the
deployed site once.

## Ratings data

- The API has **no authentication**. Anyone with the URL can read and write
  ratings, and `X-Rater-ID` is a random per-browser value that could be forged.
  There is a per-rater daily write cap. Fine for a dining-hall widget; do not
  reuse this Worker for anything sensitive, and do not present it as secure.
- A full `X-Rater-ID` is effectively a write credential. Do not expose it in a
  read endpoint; the dashboard shows an eight-character prefix.
- "Today" means the caller's local day, not the UTC day (the hall is in Vermont).
  Callers pass their own date and UTC offset.
- The live D1 may hold test ratings from previous verification runs. Clean up
  after testing so the school starts fresh.
