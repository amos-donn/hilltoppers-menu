/**
 * The numbers a page shows, computed once and served from one row.
 *
 * Two page views used to read about 4,000 rows each, because the statistics and
 * the dish list were aggregated on every request: the station breakdown joined
 * `dish_stations` to every rating row, and the dish list joined `dishes` to
 * every rating row. That is fine for one page and fatal for a free D1 plan,
 * which counts rows read against a daily limit.
 *
 * So the work moved to the cron. One pass loads the ratings once, builds every
 * page-shaped answer in memory, and writes each one to `snapshot_cache`. A read
 * route then reads one row, whatever the number of raters.
 *
 * The numbers are recomputed when a write stamps `cache_state.dirty_at` and the
 * cron next runs, at most once every `MIN_REBUILD_MS`, and at fixed times
 * through the day. A reader always gets `asOf` with the number, so a figure
 * that is a few minutes old says so instead of pretending to be live.
 */

import {
  ensureRatingsSchema,
  schoolToday,
  stationLabel,
  PERIODS,
  type Period,
  type Scope
} from './shared';
import {
  readSnapshot,
  writeSnapshots,
  readCacheState,
  markCacheBuilt,
  type CacheEnv,
  type Snapshot
} from './cache';
import {
  readEarlier,
  writeEarlier,
  type EarlierBundle,
  type EarlierVotes
} from './budget';

/** Bump when a payload shape changes, so an old row is never served. */
const V = 'v1';

/**
 * The offsets the cron keeps warm: Vermont in daylight time (240) and in
 * standard time (300), as `getTimezoneOffset()` reports them. A caller in
 * another zone still gets its own numbers; its first request computes and
 * stores that one row, and every later rebuild refreshes it like the rest.
 */
export const DEFAULT_OFFSETS = [240, 300];

/** The shortest gap between two rebuilds, however many writes arrive. */
export const MIN_REBUILD_MS = 10 * 60 * 1000;

/** One pass over the ratings, with the same cap the strength fit uses. */
const MAX_RATINGS_LOADED = 40_000;
/** The catalogue tables: read whole when the catalogue changes, and small. */
const MAX_ROWS = 50_000;
const MAX_DAYS = 366;
const MAX_CATALOG_DISHES = 300;
const DAY_MS = 86_400_000;

export interface RatingRow {
  dish_id: string;
  person: string;
  rating: number;
  updated_at: number;
}

interface DishRow {
  id: string;
  name: string;
  first_seen: string;
  last_seen: string;
}

/** What the menu served on one day: which dishes, at which meal. */
interface DaySet {
  dishes: Set<string>;
  periods: Map<string, Period[]>;
}

interface Catalog {
  dishes: DishRow[];
  /** dish id -> folded station labels it has ever been served under. */
  stations: Record<string, string[]>;
  /** dish id -> meal periods it has ever been listed in. */
  periods: Record<string, string[]>;
}

interface Data {
  dishes: DishRow[];
  ratings: RatingRow[];
  /** vote rows, one per person per day: the stats "people" block needs them. */
  votePeople: string[];
  stations: Map<string, string[]>;
  periods: Map<string, string[]>;
  days: Map<string, DaySet>;
}

/** The dish list caps at one catalogue's worth of dishes, as before. */
function round1(value: number): number {
  return Math.round((Number(value) || 0) * 10) / 10;
}

function perRater(count: number, people: number): number {
  return people === 0 ? 0 : Math.round((count / people) * 10) / 10;
}

function dayStart(offset: number, date: string): number {
  return Date.parse(`${date}T00:00:00Z`) + offset * 60_000;
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The caller's local calendar day for one instant (same rule as the SQL modifier). */
function localDay(ms: number, offset: number): string {
  return new Date(ms - offset * 60_000).toISOString().slice(0, 10);
}

/** The caller's local minute, as the timeline labels it. */
function localMinute(ms: number, offset: number): string {
  return new Date(ms - offset * 60_000).toISOString().slice(0, 16);
}

// --- keys -----------------------------------------------------------------

export function statsKey(scope: Scope): string {
  return `stats:${V}:${scope.date}:${scope.offset}`;
}

/**
 * A dish-list bundle: one row holds the list for every meal, because a page
 * view asks for one meal and a rebuild would otherwise write four rows for it.
 */
export function dishListKey(scope: Scope | null): string {
  return scope ? `dishes:${V}:today:${scope.date}:${scope.offset}` : `dishes:${V}:all`;
}

export const AGG_KEY = `agg:${V}`;

export type DailyFilter = { kind: 'all' } | { kind: 'period'; value: Period } | { kind: 'station'; value: string };

/** One row per day and offset, holding every filter the volume graph can ask for. */
export function dailyKey(scope: Scope): string {
  return `daily:${V}:${scope.date}:${scope.offset}`;
}

/** One row per day and offset, holding every station and meal timeline. */
export function timelineKey(scope: Scope): string {
  return `timeline:${V}:${scope.date}:${scope.offset}`;
}

/** The section a filter reads out of its bundle. */
function dailySection(filter: DailyFilter): string {
  if (filter.kind === 'all') return 'all';
  if (filter.kind === 'period') return `period:${filter.value}`;
  return `station:${filter.value}`;
}

// --- loading --------------------------------------------------------------

const CATALOG_KEY = `catalog:${V}`;

/**
 * The slow-moving half: the catalogue and what each dish was ever served
 * under. It changes only when the widget catalogues a day, so it is stored as
 * a row and re-read from the tables only when a catalogue write says so.
 */
async function loadCatalog(env: CacheEnv, force: boolean): Promise<Catalog> {
  if (!force) {
    const cached = await readSnapshot(env, CATALOG_KEY);
    if (cached) return cached.payload as unknown as Catalog;
  }

  const [dishRows, stationRows, periodRows] = await Promise.all([
    env.RATINGS_DB.prepare('SELECT id, name, first_seen, last_seen FROM dishes LIMIT ?')
      .bind(MAX_ROWS)
      .all<DishRow>(),
    env.RATINGS_DB.prepare('SELECT dish_id, station FROM dish_stations LIMIT ?')
      .bind(MAX_ROWS)
      .all<{ dish_id: string; station: string }>(),
    env.RATINGS_DB.prepare('SELECT dish_id, period FROM dish_periods LIMIT ?')
      .bind(MAX_ROWS)
      .all<{ dish_id: string; period: string }>()
  ]);

  const stations: Record<string, string[]> = {};
  for (const row of stationRows.results ?? []) {
    const label = stationLabel(String(row.station));
    const list = stations[row.dish_id] ?? (stations[row.dish_id] = []);
    if (!list.includes(label)) list.push(label);
  }
  const periods: Record<string, string[]> = {};
  for (const row of periodRows.results ?? []) {
    const period = String(row.period);
    if (!(PERIODS as readonly string[]).includes(period)) continue;
    const list = periods[row.dish_id] ?? (periods[row.dish_id] = []);
    if (!list.includes(period)) list.push(period);
  }

  const catalog: Catalog = {
    dishes: (dishRows.results ?? []).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      first_seen: String(row.first_seen),
      last_seen: String(row.last_seen)
    })),
    stations,
    periods
  };
  await writeSnapshots(env, [{ key: CATALOG_KEY, payload: catalog }], Date.now());
  return catalog;
}

/**
 * The dishes served on one day, and at which meal. Three narrow day reads, each
 * of which uses the day index; a table that predates the feature reads as empty.
 */
async function loadDay(env: CacheEnv, date: string): Promise<DaySet> {
  const onDay: string[] = [];
  const withStation: string[] = [];
  const periods = new Map<string, Period[]>();

  try {
    const rows = await env.RATINGS_DB.prepare('SELECT dish_id FROM dish_days WHERE day = ? LIMIT ?')
      .bind(date, MAX_ROWS)
      .all<{ dish_id: string }>();
    for (const row of rows.results ?? []) onDay.push(String(row.dish_id));
  } catch {
    // No table yet: an empty day.
  }
  try {
    const rows = await env.RATINGS_DB.prepare('SELECT dish_id FROM dish_stations WHERE day = ? LIMIT ?')
      .bind(date, MAX_ROWS)
      .all<{ dish_id: string }>();
    for (const row of rows.results ?? []) withStation.push(String(row.dish_id));
  } catch {
    // As above.
  }
  try {
    const rows = await env.RATINGS_DB.prepare('SELECT dish_id, period FROM dish_periods WHERE day = ? LIMIT ?')
      .bind(date, MAX_ROWS)
      .all<{ dish_id: string; period: string }>();
    for (const row of rows.results ?? []) {
      const period = String(row.period);
      if (!(PERIODS as readonly string[]).includes(period)) continue;
      const list = periods.get(String(row.dish_id)) ?? [];
      if (!list.includes(period as Period)) list.push(period as Period);
      periods.set(String(row.dish_id), list);
    }
  } catch {
    // As above.
  }

  // "Served today" means both a day row and a station row, the same two
  // filters the SQL used: a dish with no side cannot be placed on the page.
  const stations = new Set(withStation);
  return { dishes: new Set(onDay.filter((id) => stations.has(id))), periods };
}

function emptyDaySet(): DaySet {
  return { dishes: new Set<string>(), periods: new Map<string, Period[]>() };
}

async function loadData(env: CacheEnv, dates: string[], options: { catalogDirty?: boolean } = {}): Promise<Data> {
  await ensureRatingsSchema(env);
  const catalog = await loadCatalog(env, Boolean(options.catalogDirty));

  const ratingRows = await env.RATINGS_DB.prepare(
    'SELECT dish_id, person, rating, updated_at FROM dish_ratings LIMIT ?'
  )
    .bind(MAX_RATINGS_LOADED)
    .all<RatingRow>();
  if ((ratingRows.results ?? []).length >= MAX_RATINGS_LOADED) {
    // The cap was reached: the numbers would be short some ratings. Say so in
    // the log rather than publish a total that is quietly too low.
    console.error('[cache] more ratings than the snapshot can load:', MAX_RATINGS_LOADED);
  }

  let votePeople: string[] = [];
  try {
    // One row per person ever, not one per person per day: the trigger on
    // `votes` keeps this table, and the people count no longer reads every
    // vote row on every rebuild.
    const votes = await env.RATINGS_DB.prepare('SELECT person FROM voters LIMIT ?')
      .bind(MAX_ROWS)
      .all<{ person: string }>();
    votePeople = (votes.results ?? []).map((row) => String(row.person));
  } catch {
    // No voters table yet (a database from before it): fall back to the votes
    // once, and let the votes routes fill the small table.
    try {
      const votes = await env.RATINGS_DB.prepare('SELECT person FROM votes LIMIT ?')
        .bind(MAX_ROWS)
        .all<{ person: string }>();
      votePeople = (votes.results ?? []).map((row) => String(row.person));
    } catch {
      votePeople = [];
    }
  }

  const days = new Map<string, DaySet>();
  for (const date of dates) days.set(date, await loadDay(env, date));

  return {
    dishes: catalog.dishes,
    ratings: (ratingRows.results ?? []).map((row) => ({
      dish_id: String(row.dish_id),
      person: String(row.person),
      rating: Number(row.rating) || 0,
      updated_at: Number(row.updated_at) || 0
    })),
    votePeople,
    stations: new Map(Object.entries(catalog.stations)),
    periods: new Map(Object.entries(catalog.periods)),
    days
  };
}

/** The day me test needs: an empty day when the date was not loaded. */
function dayOf(data: Data, date: string): DaySet {
  return data.days.get(date) ?? emptyDaySet();
}

// --- builders -------------------------------------------------------------

interface Tally {
  ratings: number;
  raters: Set<string>;
  dishes: Set<string>;
  sum: number;
}

function emptyTally(): Tally {
  return { ratings: 0, raters: new Set<string>(), dishes: new Set<string>(), sum: 0 };
}

function addRating(tally: Tally, row: RatingRow): void {
  tally.ratings += 1;
  tally.raters.add(row.person);
  tally.dishes.add(row.dish_id);
  tally.sum += row.rating;
}

/**
 * The dashboard's statistics block: totals, a per-station and per-meal
 * breakdown, and the people report. Each figure is returned twice: all-time,
 * and restricted to the request's day. A dish served on two stations counts
 * toward both, so the station totals can exceed the overall total: they are a
 * per-side view, not a partition.
 */
export function statsPayload(data: Data, scope: Scope): Record<string, unknown> {
  const start = dayStart(scope.offset, scope.date);
  const end = start + DAY_MS;

  const total = emptyTally();
  const today = emptyTally();
  const people = new Set<string>();
  for (const row of data.ratings) {
    addRating(total, row);
    people.add(row.person);
    if (row.updated_at >= start && row.updated_at < end) addRating(today, row);
  }

  const byStation = new Map<string, { all: Tally; today: Tally }>();
  const byPeriod = new Map<string, { all: Tally; today: Tally }>();
  const tallyFor = (map: Map<string, { all: Tally; today: Tally }>, key: string) => {
    let entry = map.get(key);
    if (!entry) {
      entry = { all: emptyTally(), today: emptyTally() };
      map.set(key, entry);
    }
    return entry;
  };

  for (const row of data.ratings) {
    const inDay = row.updated_at >= start && row.updated_at < end;
    for (const label of data.stations.get(row.dish_id) ?? []) {
      const entry = tallyFor(byStation, label);
      addRating(entry.all, row);
      if (inDay) addRating(entry.today, row);
    }
    for (const period of data.periods.get(row.dish_id) ?? []) {
      const entry = tallyFor(byPeriod, period);
      addRating(entry.all, row);
      if (inDay) addRating(entry.today, row);
    }
  }

  const stations = [...byStation.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([station, entry]) => ({
      station,
      ratings: entry.all.ratings,
      raters: entry.all.raters.size,
      dishes: entry.all.dishes.size,
      average: round1(entry.all.ratings ? entry.all.sum / entry.all.ratings : 0),
      today: {
        ratings: entry.today.ratings,
        raters: entry.today.raters.size,
        dishes: entry.today.dishes.size,
        average: round1(entry.today.ratings ? entry.today.sum / entry.today.ratings : 0)
      }
    }));

  // Every period is listed even when nothing was rated in it, so the dashboard
  // shows a stable Breakfast / Lunch / Dinner row set.
  const periods = PERIODS.map((name) => {
    const entry = byPeriod.get(name);
    const all = entry?.all ?? emptyTally();
    const inDay = entry?.today ?? emptyTally();
    return {
      period: name,
      ratings: all.ratings,
      raters: all.raters.size,
      dishes: all.dishes.size,
      average: round1(all.ratings ? all.sum / all.ratings : 0),
      ratingsPerRater: perRater(all.ratings, all.raters.size),
      today: {
        ratings: inDay.ratings,
        raters: inDay.raters.size,
        dishes: inDay.dishes.size,
        average: round1(inDay.ratings ? inDay.sum / inDay.ratings : 0),
        ratingsPerRater: perRater(inDay.ratings, inDay.raters.size)
      }
    };
  });

  // How far the one person id reaches. Counts only: no id leaves the server.
  const votePeople = new Set(data.votePeople);
  const ratingPeople = people;
  let bothPeople = 0;
  let votesUnmatched = 0;
  for (const person of data.votePeople) {
    if (ratingPeople.has(person)) bothPeople += 1;
    else votesUnmatched += 1;
  }
  let ratingsUnmatched = 0;
  for (const row of data.ratings) {
    if (!votePeople.has(row.person)) ratingsUnmatched += 1;
  }

  return {
    totalRatings: total.ratings,
    raters: total.raters.size,
    catalogue: data.dishes.length,
    ratedDishes: total.dishes.size,
    average: round1(total.ratings ? total.sum / total.ratings : 0),
    ratingsPerRater: perRater(total.ratings, total.raters.size),
    date: scope.date,
    today: {
      totalRatings: today.ratings,
      raters: today.raters.size,
      ratedDishes: today.dishes.size,
      average: round1(today.ratings ? today.sum / today.ratings : 0),
      ratingsPerRater: perRater(today.ratings, today.raters.size)
    },
    stations,
    periods,
    people: {
      votes: votePeople.size,
      ratings: ratingPeople.size,
      both: bothPeople,
      unmatched: { votes: votesUnmatched, ratings: ratingsUnmatched }
    }
  };
}

/**
 * The dish list: the catalogue with a count and an average per dish. `scope`
 * null is the all-time list and filters only by meal; a scope narrows both the
 * dishes (what the menu served that day) and the ratings (cast that day).
 *
 * The two filters are deliberately different: a dish on today's menu that
 * nobody rated today reports zero rather than disappearing.
 */
export function dishListPayload(
  data: Data,
  scope: Scope | null,
  period: Period | null
): Record<string, unknown> {
  const start = scope ? dayStart(scope.offset, scope.date) : 0;
  const end = scope ? start + DAY_MS : 0;
  const served = scope ? dayOf(data, scope.date) : null;

  const counts = new Map<string, { count: number; sum: number }>();
  for (const row of data.ratings) {
    if (scope && (row.updated_at < start || row.updated_at >= end)) continue;
    const entry = counts.get(row.dish_id) ?? { count: 0, sum: 0 };
    entry.count += 1;
    entry.sum += row.rating;
    counts.set(row.dish_id, entry);
  }

  const rows = data.dishes
    .filter((dish) => {
      if (scope) {
        if (!served || !served.dishes.has(dish.id)) return false;
        if (period && !(served.periods.get(dish.id) ?? []).includes(period)) return false;
      } else if (period && !(data.periods.get(dish.id) ?? []).includes(period)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.last_seen === b.last_seen ? a.name.localeCompare(b.name) : a.last_seen < b.last_seen ? 1 : -1))
    .slice(0, MAX_CATALOG_DISHES)
    .map((dish) => {
      const entry = counts.get(dish.id);
      return {
        id: dish.id,
        name: dish.name,
        firstSeen: dish.first_seen,
        lastSeen: dish.last_seen,
        count: entry?.count ?? 0,
        average: entry && entry.count ? round1(entry.sum / entry.count) : null
      };
    });

  return {
    scope: scope ? 'today' : 'all',
    period,
    date: scope ? scope.date : schoolToday(),
    dishes: rows
  };
}

/**
 * Every dish with its count and average: one row instead of a grouped scan.
 *
 * With a scope it counts only the ratings cast that day, which is what a first
 * page load shows. Without one it is the all-time figure, read only when a
 * reader asks for history.
 */
export function aggPayload(data: Data, scope: Scope | null = null): Record<string, unknown> {
  const start = scope ? dayStart(scope.offset, scope.date) : 0;
  const end = scope ? start + DAY_MS : 0;
  const counts = new Map<string, { count: number; sum: number }>();
  for (const row of data.ratings) {
    if (scope && (row.updated_at < start || row.updated_at >= end)) continue;
    const entry = counts.get(row.dish_id) ?? { count: 0, sum: 0 };
    entry.count += 1;
    entry.sum += row.rating;
    counts.set(row.dish_id, entry);
  }
  const ratings: Record<string, { count: number; average: number }> = {};
  for (const [id, entry] of counts) {
    ratings[id] = { count: entry.count, average: round1(entry.sum / entry.count) };
  }
  return { ratings };
}

/** How many ratings were cast on each day, in the caller's timezone, gaps filled. */
export function dailyPayload(data: Data, scope: Scope, filter: DailyFilter): Record<string, unknown> {
  const byDay = new Map<string, number>();
  for (const row of data.ratings) {
    if (filter.kind === 'period' && !(data.periods.get(row.dish_id) ?? []).includes(filter.value)) continue;
    if (filter.kind === 'station' && !(data.stations.get(row.dish_id) ?? []).includes(filter.value)) continue;
    const day = localDay(row.updated_at, scope.offset);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }

  const days: { day: string; count: number }[] = [];
  if (byDay.size) {
    const keys = [...byDay.keys()].sort();
    let at = Date.parse(`${keys[0]}T00:00:00Z`);
    const end = Date.parse(`${keys[keys.length - 1]}T00:00:00Z`);
    for (let n = 0; n < MAX_DAYS && at <= end; n++) {
      const day = new Date(at).toISOString().slice(0, 10);
      days.push({ day, count: byDay.get(day) ?? 0 });
      at += DAY_MS;
    }
  }

  return {
    date: scope.date,
    period: filter.kind === 'period' ? filter.value : null,
    category: filter.kind === 'station' ? filter.value : null,
    total: days.reduce((sum, day) => sum + day.count, 0),
    days
  };
}

/**
 * Per-minute history for one station or one meal: each bucket's own average and
 * the running average up to that bucket, which is the line a reader means by
 * "the average over time". Bucketed by the caller's minute, and a bucket also
 * carries its own day so a quiet Tuesday is not mistaken for a quiet minute.
 */
export function timelinePayload(
  data: Data,
  scope: Scope,
  kind: 'station' | 'period',
  name: string
): Record<string, unknown> {
  const ids = new Set(
    kind === 'station'
      ? [...data.stations.entries()].filter(([, labels]) => labels.includes(name)).map(([id]) => id)
      : [...data.periods.entries()].filter(([, periods]) => periods.includes(name as Period)).map(([id]) => id)
  );

  const buckets = new Map<string, { count: number; sum: number; lastAt: number }>();
  for (const row of data.ratings) {
    if (!ids.has(row.dish_id)) continue;
    const minute = localMinute(row.updated_at, scope.offset);
    const bucket = buckets.get(minute) ?? { count: 0, sum: 0, lastAt: 0 };
    bucket.count += 1;
    bucket.sum += row.rating;
    bucket.lastAt = Math.max(bucket.lastAt, row.updated_at);
    buckets.set(minute, bucket);
  }

  let runningCount = 0;
  let runningSum = 0;
  const timeline = [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([minute, bucket]) => {
      runningCount += bucket.count;
      runningSum += bucket.sum;
      const rawAt = bucket.lastAt;
      return {
        at: Math.floor(rawAt / 60_000) * 60_000,
        minute,
        rawAt,
        day: minute.slice(0, 10),
        count: bucket.count,
        average: round1(bucket.sum / bucket.count),
        running: round1(runningSum / runningCount),
        runningCount
      };
    });

  return {
    scope: kind,
    label: name,
    date: scope.date,
    count: runningCount,
    average: runningCount ? round1(runningSum / runningCount) : 0,
    timeline,
    ratings: []
  };
}

// --- the reads ------------------------------------------------------------

async function stored(env: CacheEnv, key: string, build: () => Record<string, unknown>): Promise<Snapshot> {
  const cached = await readSnapshot(env, key);
  if (cached) return cached;
  const computedAt = Date.now();
  const payload = build();
  await writeSnapshots(env, [{ key, payload }], computedAt);
  return { payload, computedAt };
}

/**
 * The stats block for one day and offset. A cache miss is the first-ever view of
 * that day (or of a caller outside Vermont's offsets): it is computed once and
 * stored, then read like any other row.
 */
export async function statsSnapshot(env: CacheEnv, scope: Scope): Promise<Snapshot> {
  const cached = await readSnapshot(env, statsKey(scope));
  if (cached) return cached;
  const data = await loadData(env, [scope.date]);
  return stored(env, statsKey(scope), () => statsPayload(data, scope));
}

export async function dishListSnapshot(
  env: CacheEnv,
  scope: Scope | null,
  period: Period | null
): Promise<Snapshot> {
  const key = dishListKey(scope);
  const section = period ?? 'all';
  const cached = await readSnapshot(env, key);
  if (cached) {
    return { payload: (cached.payload[section] ?? {}) as Record<string, unknown>, computedAt: cached.computedAt };
  }
  const data = await loadData(env, scope ? [scope.date] : []);
  const computedAt = Date.now();
  const bundle = dishBundle(data, scope);
  await writeSnapshots(env, [{ key, payload: bundle }], computedAt);
  return { payload: bundle[section], computedAt };
}

/**
 * Today's per-dish count and average, for a first page load.
 *
 * It lives in the same bundle as that day's dish lists, so a first load is one
 * row and a rebuild writes no extra row. `scope=all` on `/api/ratings` is what
 * reads the all-time figures instead, and only when a reader asks for them.
 */
export async function todayAggSnapshot(env: CacheEnv, scope: Scope): Promise<Snapshot> {
  const key = dishListKey(scope);
  const cached = await readSnapshot(env, key);
  if (cached && cached.payload.agg) {
    return { payload: cached.payload.agg as Record<string, unknown>, computedAt: cached.computedAt };
  }
  const data = await loadData(env, [scope.date]);
  const computedAt = Date.now();
  const bundle = dishBundle(data, scope);
  await writeSnapshots(env, [{ key, payload: bundle }], computedAt);
  return { payload: bundle.agg, computedAt };
}

export async function aggSnapshot(env: CacheEnv): Promise<Snapshot> {
  const cached = await readSnapshot(env, AGG_KEY);
  if (cached) return cached;
  const data = await loadData(env, []);
  return stored(env, AGG_KEY, () => aggPayload(data));
}

export async function dailySnapshot(env: CacheEnv, scope: Scope, filter: DailyFilter): Promise<Snapshot> {
  const key = dailyKey(scope);
  const section = dailySection(filter);
  const cached = await readSnapshot(env, key);
  if (cached) {
    return { payload: (cached.payload[section] ?? {}) as Record<string, unknown>, computedAt: cached.computedAt };
  }
  const data = await loadData(env, []);
  const computedAt = Date.now();
  const bundle = dailyBundle(data, scope, stationLabels(data));
  await writeSnapshots(env, [{ key, payload: bundle }], computedAt);
  return { payload: bundle[section], computedAt };
}

export async function timelineSnapshot(
  env: CacheEnv,
  scope: Scope,
  kind: 'station' | 'period',
  name: string
): Promise<Snapshot> {
  const key = timelineKey(scope);
  const section = `${kind}:${name}`;
  const cached = await readSnapshot(env, key);
  if (cached) {
    return { payload: (cached.payload[section] ?? {}) as Record<string, unknown>, computedAt: cached.computedAt };
  }
  const data = await loadData(env, []);
  const computedAt = Date.now();
  const bundle = timelineBundle(data, scope, stationLabels(data));
  await writeSnapshots(env, [{ key, payload: bundle }], computedAt);
  return { payload: bundle[section], computedAt };
}

// --- bundles --------------------------------------------------------------

/** Every station label any dish has been served under, sorted. */
function stationLabels(data: Data): string[] {
  return [...new Set([...data.stations.values()].flat())].sort();
}

function dishBundle(data: Data, scope: Scope | null): Record<string, Record<string, unknown>> {
  const bundle: Record<string, Record<string, unknown>> = {};
  for (const period of [null, ...PERIODS] as (Period | null)[]) {
    bundle[period ?? 'all'] = dishListPayload(data, scope, period);
  }
  // The day's per-dish averages ride in the same row, so the widget's first
  // load reads one row rather than an all-time aggregate.
  if (scope) bundle.agg = aggPayload(data, scope);
  return bundle;
}

function dailyBundle(
  data: Data,
  scope: Scope,
  labels: string[]
): Record<string, Record<string, unknown>> {
  const bundle: Record<string, Record<string, unknown>> = {
    all: dailyPayload(data, scope, { kind: 'all' })
  };
  for (const period of PERIODS) {
    bundle[`period:${period}`] = dailyPayload(data, scope, { kind: 'period', value: period });
  }
  for (const label of labels) {
    bundle[`station:${label}`] = dailyPayload(data, scope, { kind: 'station', value: label });
  }
  return bundle;
}

function timelineBundle(
  data: Data,
  scope: Scope,
  labels: string[]
): Record<string, Record<string, unknown>> {
  const bundle: Record<string, Record<string, unknown>> = {};
  for (const label of labels) {
    bundle[`station:${label}`] = timelinePayload(data, scope, 'station', label);
  }
  for (const period of PERIODS) {
    bundle[`period:${period}`] = timelinePayload(data, scope, 'period', period);
  }
  return bundle;
}

// --- the rebuild ----------------------------------------------------------

export interface RefreshResult {
  rebuilt: boolean;
  keys: number;
  computedAt: number;
}

/**
 * The day and offset a cached key is about, or null for a key that is not about
 * a day (the all-time dish lists and the per-dish averages).
 *
 * Only today and yesterday are ever rebuilt: a past day's window cannot gain a
 * rating, because a rating is always stamped with the time it was cast.
 */
function scopeOfKey(key: string): { date: string; offset: number } | null {
  const patterns = [
    /^stats:v1:(\d{4}-\d{2}-\d{2}):(-?\d+)$/,
    /^dishes:v1:today:(\d{4}-\d{2}-\d{2}):(-?\d+)$/,
    /^daily:v1:(\d{4}-\d{2}-\d{2}):(-?\d+)$/,
    /^timeline:v1:(\d{4}-\d{2}-\d{2}):(-?\d+)$/
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(key);
    if (match) return { date: match[1], offset: Number(match[2]) };
  }
  return null;
}

/**
 * A cap on the day/offset pairs one rebuild refreshes, whatever is stored. Four
 * are the warm pair (today and yesterday at both offsets), so two are left for
 * the past dates someone is browsing. The cap keeps a rebuild inside one
 * invocation's statement budget on the free plan.
 */
const MAX_SCOPES = 6;

/**
 * Rebuilds every snapshot the pages read, in one pass over the ratings.
 *
 * Called by the cron. It does nothing when no write has landed since the last
 * build, and never more often than `MIN_REBUILD_MS` unless forced, so a busy
 * lunch can add at most a handful of rebuilds rather than one per rating.
 */
export async function refreshSnapshots(
  env: CacheEnv,
  options: { force?: boolean } = {}
): Promise<RefreshResult> {
  await ensureRatingsSchema(env);
  const state = await readCacheState(env);
  const now = Date.now();
  const dirty = state.dirtyAt > state.builtAt;
  const due = now - state.builtAt >= MIN_REBUILD_MS;
  if (!options.force && !(dirty && due)) {
    return { rebuilt: false, keys: 0, computedAt: state.builtAt };
  }

  // The day the school is in, not the UTC day: after 7pm in Vermont those are
  // two different days, and every key the pages read is keyed by the school's.
  const today = schoolToday(now);
  const yesterday = shiftDate(today, -1);

  // The two offsets the hall uses are always rebuilt. Any other day/offset a
  // caller asked for is rebuilt too, so a page outside Vermont is never served
  // a number from the first time it looked: whatever is cached stays fresh.
  const wanted = new Map<string, Scope>();
  const add = (date: string, offset: number) => {
    if (wanted.size >= MAX_SCOPES) return;
    wanted.set(`${date}:${offset}`, scopeFor(date, offset));
  };
  for (const date of [today, yesterday]) {
    for (const offset of DEFAULT_OFFSETS) add(date, offset);
  }
  try {
    const existing = await env.RATINGS_DB
      .prepare('SELECT key FROM snapshot_cache ORDER BY computed_at DESC LIMIT 500')
      .all<{ key: string }>();
    for (const row of existing.results ?? []) {
      const scope = scopeOfKey(String(row.key));
      if (scope) add(scope.date, scope.offset);
    }
  } catch {
    // No cache table yet: the warm pair is enough.
  }
  const scopes = [...wanted.values()];

  // Only the dish lists need what the menu served on a day. Statistics,
  // histograms and timelines are built from the ratings and the catalogue, so a
  // past day's key costs no extra query.
  const dishDates = new Set<string>([today, yesterday]);
  if (state.catalogDirty) {
    for (const scope of scopes) {
      if (dishDates.size >= 4) break;
      dishDates.add(scope.date);
    }
  }
  const data = await loadData(env, [...dishDates], { catalogDirty: state.catalogDirty });
  const rows: { key: string; payload: unknown }[] = [];

  // The all-time dish list does not depend on the day, only on the meal, so it
  // is one bundle for every meal.
  rows.push({ key: dishListKey(null), payload: dishBundle(data, null) });
  rows.push({ key: AGG_KEY, payload: aggPayload(data) });

  const labels = stationLabels(data);
  for (const scope of scopes) {
    rows.push({ key: statsKey(scope), payload: statsPayload(data, scope) });
    if (dishDates.has(scope.date)) {
      rows.push({ key: dishListKey(scope), payload: dishBundle(data, scope) });
    }
    rows.push({ key: dailyKey(scope), payload: dailyBundle(data, scope, labels) });
    rows.push({ key: timelineKey(scope), payload: timelineBundle(data, scope, labels) });
  }

  await writeSnapshots(env, rows, now);
  await markCacheBuilt(env, now, { catalog: true });

  // The same payloads go to KV, one value, so the read routes can answer from
  // them on a day the free plan's rows are nearly spent. It is written here and
  // not on a request: a request must not pay for the page it is about to read.
  await writeEarlierBundle(env, rows, today, now);
  await refreshEarlierVotes(env, { force: true });

  return { rebuilt: true, keys: rows.length, computedAt: now };
}

/**
 * Copies the page payloads this rebuild just built into one KV value.
 *
 * Only today's rows are copied: the guard answers "the page as it was", and a
 * past day is already frozen in D1, so it is still there when the allowance
 * recovers.
 */
async function writeEarlierBundle(
  env: CacheEnv,
  rows: { key: string; payload: unknown }[],
  today: string,
  computedAt: number
): Promise<void> {
  const stats: Record<string, Record<string, unknown>> = {};
  const dishesToday: Record<string, Record<string, Record<string, unknown>>> = {};
  const agg: Record<string, Record<string, unknown>> = {};
  const daily: Record<string, Record<string, Record<string, unknown>>> = {};
  let dishesAll: Record<string, Record<string, unknown>> | undefined;
  let aggAll: Record<string, unknown> | undefined;

  for (const row of rows) {
    const statsMatch = /^stats:v1:(\d{4}-\d{2}-\d{2}):(-?\d+)$/.exec(row.key);
    if (statsMatch && statsMatch[1] === today) {
      stats[statsMatch[2]] = row.payload as Record<string, unknown>;
      continue;
    }
    const dishesMatch = /^dishes:v1:today:(\d{4}-\d{2}-\d{2}):(-?\d+)$/.exec(row.key);
    if (dishesMatch && dishesMatch[1] === today) {
      const bundle = row.payload as Record<string, Record<string, unknown>>;
      dishesToday[dishesMatch[2]] = bundle;
      if (bundle.agg) agg[dishesMatch[2]] = bundle.agg;
      continue;
    }
    if (row.key === dishListKey(null)) {
      dishesAll = row.payload as Record<string, Record<string, unknown>>;
      continue;
    }
    if (row.key === AGG_KEY) {
      aggAll = row.payload as Record<string, unknown>;
      continue;
    }
    const dailyMatch = /^daily:v1:(\d{4}-\d{2}-\d{2}):(-?\d+)$/.exec(row.key);
    if (dailyMatch && dailyMatch[1] === today) {
      daily[dailyMatch[2]] = row.payload as Record<string, Record<string, unknown>>;
    }
  }

  await writeEarlier(env, { stats, dishesToday, agg, aggAll, daily, dishesAll }, computedAt);
}

/** The poll's day is the school's day, and so is every other day here. */

/** One day's two vote counts, from that day's rows only. */
async function dayCounts(env: CacheEnv, day: string): Promise<{ ck: number; gf: number }> {
  const rows = await env.RATINGS_DB
    .prepare('SELECT side, COUNT(*) AS n FROM votes WHERE day = ? GROUP BY side')
    .bind(day)
    .all<{ side: string; n: number }>();
  const out = { ck: 0, gf: 0 };
  for (const row of rows.results ?? []) {
    if (row.side === 'classicKitchen') out.ck = Number(row.n) || 0;
    if (row.side === 'globalFare') out.gf = Number(row.n) || 0;
  }
  return out;
}

/** Every day's two counts, read once, on the first run after this deploy. */
async function everyDayCounts(env: CacheEnv): Promise<Record<string, { ck: number; gf: number }>> {
  const out: Record<string, { ck: number; gf: number }> = {};
  try {
    const rows = await env.RATINGS_DB
      .prepare(
        `SELECT day,
                SUM(CASE WHEN side = 'classicKitchen' THEN 1 ELSE 0 END) AS ck,
                SUM(CASE WHEN side = 'globalFare' THEN 1 ELSE 0 END) AS gf
           FROM votes GROUP BY day`
      )
      .all<{ day: string; ck: number; gf: number }>();
    for (const row of rows.results ?? []) {
      out[String(row.day)] = { ck: Number(row.ck) || 0, gf: Number(row.gf) || 0 };
    }
  } catch {
    // No votes table yet: an empty map, and the poll says nothing is ready.
  }
  return out;
}

/** The day's mean score per side, from that day's score rows only. */
async function dayMeans(env: CacheEnv, day: string): Promise<EarlierVotes['means']> {
  const means: EarlierVotes['means'] = {
    classicKitchen: { n: 0, mean: null },
    globalFare: { n: 0, mean: null }
  };
  try {
    const rows = await env.RATINGS_DB
      .prepare('SELECT side, COUNT(*) AS n, AVG(score) AS mean FROM side_scores WHERE day = ? GROUP BY side')
      .bind(day)
      .all<{ side: string; n: number; mean: number | null }>();
    for (const row of rows.results ?? []) {
      if (row.side !== 'classicKitchen' && row.side !== 'globalFare') continue;
      const n = Number(row.n) || 0;
      means[row.side] = { n, mean: n ? Math.round((Number(row.mean) || 0) * 1000) / 1000 : null };
    }
  } catch {
    // No scores table yet: both sides read zero.
  }
  return means;
}

/** Whether the day's menu is in the database: the same signal the poll opens on. */
async function menuIsUp(env: CacheEnv, day: string): Promise<boolean> {
  try {
    const row = await env.RATINGS_DB.prepare('SELECT date FROM menu_days WHERE date = ?')
      .bind(day)
      .first<{ date: string }>();
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * The poll numbers the whole page shares: today's split, today's means, and every
 * closed day's two counts.
 *
 * The closed days are the expensive part, and they never change: a vote is only
 * accepted for the school's today, so once a day has ended its counts are final.
 * So the map is kept in KV and only today and yesterday are re-read. Before the
 * first run there is no map, and the whole votes table is read once to make it.
 */
export async function refreshEarlierVotes(
  env: CacheEnv,
  options: { force?: boolean } = {}
): Promise<boolean> {
  const now = Date.now();
  const today = schoolToday(now);
  const previous: EarlierBundle | null = await readEarlier(env);
  if (!options.force && previous?.votes?.date === today) return false;

  const outcomes: Record<string, { ck: number; gf: number }> = previous?.votes?.outcomes
    ? { ...previous.votes.outcomes }
    : await everyDayCounts(env);

  const yesterday = shiftDate(today, -1);
  for (const day of [today, yesterday]) {
    const counts = await dayCounts(env, day);
    if (counts.ck + counts.gf > 0) outcomes[day] = counts;
    else if (day === today) outcomes[day] = counts;
    else delete outcomes[day];
  }

  // "Enough days to train on": a day with at least three votes, in the last 90
  // days, capped at the fourteen the prediction needs.
  const since = shiftDate(today, -90);
  const ready = Object.entries(outcomes).filter(
    ([day, entry]) => day >= since && entry.ck + entry.gf >= 3
  ).length;

  const counts = outcomes[today] ?? { ck: 0, gf: 0 };
  const total = counts.ck + counts.gf;
  const votes: EarlierVotes = {
    date: today,
    open: await menuIsUp(env, today),
    total,
    split: { classicKitchen: counts.ck, globalFare: counts.gf },
    shares: {
      classicKitchen: total ? Math.round((counts.ck / total) * 1000) / 1000 : 0,
      globalFare: total ? Math.round((counts.gf / total) * 1000) / 1000 : 0
    },
    means: await dayMeans(env, today),
    days: Math.min(14, ready),
    outcomes
  };

  await writeEarlier(env, { votes }, now);
  return true;
}

function scopeFor(date: string, offset: number): Scope {
  const startMs = dayStart(offset, date);
  return { date, offset, startMs, endMs: startMs + DAY_MS };
}
