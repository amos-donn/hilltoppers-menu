/**
 * What every ratings route shares: the table definitions, the station and meal
 * names, and the day window a request is about.
 *
 * It lives apart from `ratings.ts` so the snapshot builder (`snapshots.ts`) can
 * use the same names and the same schema without importing the route module
 * back. The routes still re-export the few names the tests and other modules
 * import from `ratings.ts`.
 */

export interface RatingsEnv {
  RATINGS_DB: D1Database;
}

export interface SchemaEnv {
  RATINGS_DB: D1Database;
}

export const MAX_DISH_ID_LENGTH = 140;

/**
 * The meal periods a dish can be served in. The source site publishes three,
 * and the widget catalogues each dish under the one it was listed in, so the
 * dashboard can answer "what did people think of breakfast" rather than only
 * "what did people think".
 */
export const PERIODS = ['breakfast', 'lunch', 'dinner'] as const;
export type Period = (typeof PERIODS)[number];

/**
 * The permanent sections the menu carries below the two daily stations. They
 * are the same every day, but the widget catalogues them like a station so the
 * dashboard can break ratings down per section. Kept in sync with
 * `STATIC_SECTIONS` in index.html.
 */
export const STATIC_SECTIONS = ['Soupside', 'Sauce + Stone', 'Greens', 'Sandwich'];

export const CLASSIC_LABEL = 'Classic Kitchen';
export const GLOBAL_LABEL = 'Global Fare';

/**
 * The station labels, folded together so the two spellings the source site has
 * used for the same kitchen ("Classic Kitchen" / "Classic") count as one side
 * everywhere the breakdown is computed. Kept here as SQL for the few queries
 * that still fold in the database.
 */
export const STATION_LABEL_SQL = `CASE
             WHEN station LIKE 'classic%' THEN '${CLASSIC_LABEL}'
             WHEN station LIKE 'global%' THEN '${GLOBAL_LABEL}'
             ELSE station
           END`;

/** The folded label for one raw station name: the JS twin of `STATION_LABEL_SQL`. */
export function stationLabel(value: string): string {
  const lower = value.trim().toLowerCase();
  if (lower.startsWith('classic')) return CLASSIC_LABEL;
  if (lower.startsWith('global')) return GLOBAL_LABEL;
  return value.trim();
}

/** Resolves a caller's station name to the folded label, or null if unknown. */
export function stationMatcher(value: string): string | null {
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower.startsWith('classic')) return CLASSIC_LABEL;
  if (lower.startsWith('global')) return GLOBAL_LABEL;
  // The static sections are catalogued under their exact section name, so they
  // are matched exactly rather than by prefix ("Sauce + Stone" would otherwise
  // be ambiguous with nothing, but exactness keeps a typo from silently
  // matching a different section).
  const section = STATIC_SECTIONS.find((name) => name.toLowerCase() === lower);
  return section ?? null;
}

export function periodMatcher(value: string): Period | null {
  const lower = value.trim().toLowerCase();
  return (PERIODS as readonly string[]).includes(lower) ? (lower as Period) : null;
}

/** Must match `dishId()` in index.html so the widget and the API agree. */
export function dishId(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * The hall's time zone. Every day this Worker decides on its own is the school's
 * day, not the UTC day: at 7pm in Vermont the UTC date has already rolled over,
 * and a Worker on the UTC day would jump to tomorrow's menu and lose the day's
 * ratings and poll.
 */
export const SCHOOL_TIME_ZONE = 'America/New_York';

/** The school's calendar day, as YYYY-MM-DD. */
export function schoolToday(now: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SCHOOL_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(now));
}

/**
 * How many minutes the hall's clock is behind UTC at `now`: 240 in summer and
 * 300 in winter. It is the same number `getTimezoneOffset()` gives a browser in
 * Vermont, so a request that names no offset is read on the hall's clock.
 */
export function schoolOffset(now: number = Date.now()): number {
  try {
    const name = new Intl.DateTimeFormat('en-US', {
      timeZone: SCHOOL_TIME_ZONE,
      timeZoneName: 'longOffset'
    })
      .formatToParts(new Date(now))
      .find((part) => part.type === 'timeZoneName')?.value;
    // "GMT-5" for a whole hour and "GMT-5:30" where the minutes are not zero.
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name ?? '');
    if (match) {
      return (match[1] === '-' ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3] ?? 0));
    }
  } catch {
    // Fall through to the winter offset: the hall is never east of UTC.
  }
  return 300;
}

/**
 * Every table a ratings, statistics or leaderboard route reads. They are made
 * on first use, like the menu and vote tables, so a first-ever request or a
 * database that never had `schema.sql` applied answers an empty result instead
 * of throwing "no such table". The statements are idempotent and create only:
 * no existing table or row is changed.
 *
 * The last four are indexes, and they are what keeps a read narrow: without
 * `dish_ratings_by_person` a "my rating" lookup scans the whole table, and
 * without a `day` index each day filter reads every station row ever written.
 */
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS dishes (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     first_seen TEXT NOT NULL,
     last_seen TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS dish_days (
     dish_id TEXT NOT NULL,
     day TEXT NOT NULL,
     PRIMARY KEY (dish_id, day)
   )`,
  `CREATE INDEX IF NOT EXISTS dish_days_by_day ON dish_days (day)`,
  `CREATE TABLE IF NOT EXISTS dish_stations (
     dish_id TEXT NOT NULL,
     station TEXT NOT NULL,
     day TEXT NOT NULL,
     PRIMARY KEY (dish_id, station, day)
   )`,
  `CREATE INDEX IF NOT EXISTS dish_stations_by_day ON dish_stations (day)`,
  `CREATE TABLE IF NOT EXISTS dish_periods (
     dish_id TEXT NOT NULL,
     period TEXT NOT NULL,
     day TEXT NOT NULL,
     PRIMARY KEY (dish_id, period, day)
   )`,
  `CREATE INDEX IF NOT EXISTS dish_periods_by_day ON dish_periods (day)`,
  `CREATE TABLE IF NOT EXISTS dish_ratings (
     dish_id TEXT NOT NULL,
     person TEXT NOT NULL,
     rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (dish_id, person)
   )`,
  `CREATE INDEX IF NOT EXISTS dish_ratings_by_dish ON dish_ratings (dish_id)`,
  `CREATE INDEX IF NOT EXISTS dish_ratings_by_person ON dish_ratings (person)`,
  `CREATE TABLE IF NOT EXISTS rater_writes (
     person TEXT NOT NULL,
     day TEXT NOT NULL,
     count INTEGER NOT NULL,
     PRIMARY KEY (person, day)
   )`,
  `CREATE TABLE IF NOT EXISTS leaderboard_cache (
     key TEXT PRIMARY KEY,
     payload TEXT NOT NULL,
     computed_at INTEGER NOT NULL,
     ratings INTEGER NOT NULL
   )`,
  // One row per page-shaped answer: the stats block, a dish list, the per-dish
  // averages, the per-day histogram and the per-station timelines. A read route
  // fetches one row and never aggregates the ratings table itself.
  `CREATE TABLE IF NOT EXISTS snapshot_cache (
     key TEXT PRIMARY KEY,
     payload TEXT NOT NULL,
     computed_at INTEGER NOT NULL
   )`,
  // One row of bookkeeping: when a write last made the snapshots stale, when
  // the cron last rebuilt them, and when the dish strength fit was rebuilt.
  `CREATE TABLE IF NOT EXISTS cache_state (
     id TEXT PRIMARY KEY,
     dirty_at INTEGER NOT NULL,
     built_at INTEGER NOT NULL,
     board_at INTEGER NOT NULL,
     catalog_dirty INTEGER NOT NULL DEFAULT 0
   )`
];

let schemaReady = false;
let stationsReady = false;
let periodsReady = false;

/**
 * `wrangler deploy` does not run schema.sql, so the tables are made on first
 * use. The flag keeps this to one run per isolate: the statements are cheap but
 * they are still statements, and a read route must not pay for them.
 */
export async function ensureRatingsSchema(env: SchemaEnv): Promise<void> {
  if (schemaReady) return;
  for (const sql of SCHEMA_SQL) await env.RATINGS_DB.prepare(sql).run();
  schemaReady = true;
}

/** Exposed so the tests can run the same statements against a fresh database. */
export function ratingsSchemaStatements(): string[] {
  return [...SCHEMA_SQL];
}

/**
 * Forget that this isolate made the tables. The tests drop a table to simulate a
 * database from before that table existed, and need the next call to recreate
 * it; a live isolate never needs this.
 */
export function resetRatingsSchemaCache(): void {
  schemaReady = false;
  stationsReady = false;
  periodsReady = false;
}

/**
 * `dish_stations` was added after the first deploy, and this Worker has no
 * migration step, so the table is created on first use. Once per isolate is
 * enough: the idempotent `CREATE` used to run on every stats and dish-list
 * request, which is a write every request does not need to make.
 */
export async function ensureStationsTable(env: SchemaEnv): Promise<void> {
  if (stationsReady) return;
  try {
    await env.RATINGS_DB
      .prepare(
        `CREATE TABLE IF NOT EXISTS dish_stations (
           dish_id TEXT NOT NULL,
           station TEXT NOT NULL,
           day TEXT NOT NULL,
           PRIMARY KEY (dish_id, station, day)
         )`
      )
      .run();
    stationsReady = true;
  } catch {
    // A failure here should not take the whole request down; the per-side
    // cards will just be empty.
  }
}

/** `dish_stations`'s counterpart for meal periods. */
export async function ensurePeriodsTable(env: SchemaEnv): Promise<void> {
  if (periodsReady) return;
  try {
    await env.RATINGS_DB
      .prepare(
        `CREATE TABLE IF NOT EXISTS dish_periods (
           dish_id TEXT NOT NULL,
           period TEXT NOT NULL,
           day TEXT NOT NULL,
           PRIMARY KEY (dish_id, period, day)
         )`
      )
      .run();
    periodsReady = true;
  } catch {
    // As above: an empty per-meal card beats a 503.
  }
}

/**
 * The day a request is about, as a half-open epoch-millisecond window.
 *
 * Ratings are stamped with `Date.now()`, so "today's ratings" has to be a
 * window over `updated_at`. The dashboard sends its own calendar date and its
 * UTC offset rather than the Worker deriving the date, because the hall is in
 * Vermont: at 8pm Eastern the UTC date has already rolled over, and a rating
 * cast over dinner would land on tomorrow's menu.
 *
 * `getTimezoneOffset()` counts minutes *behind* UTC (240 for EDT), so local
 * midnight in epoch milliseconds is UTC midnight plus that many minutes.
 */
export interface Scope {
  date: string;
  offset: number;
  startMs: number;
  endMs: number;
}

export function resolveScope(request: Request): Scope {
  return scopeOf(new URL(request.url));
}

export function scopeOf(url: URL, now: number = Date.now()): Scope {
  const raw = url.searchParams.get('date');
  // The day the Worker picks itself is the school's day. A caller that sends
  // its own date and offset still gets exactly the window it asked for.
  const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : schoolToday(now);
  const rawOffset = url.searchParams.get('offset');
  const parsedOffset = Number(rawOffset);
  // Anything beyond a day either way is nonsense; clamp rather than reject so a
  // bad widget cannot blank the dashboard. A missing offset is the hall's own,
  // so a bare `date=` still means that day in Vermont rather than in UTC.
  const offset = rawOffset !== null && Number.isFinite(parsedOffset)
    ? Math.max(-840, Math.min(840, parsedOffset))
    : schoolOffset(Date.parse(`${date}T12:00:00Z`));
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  const startMs = midnightUtc + offset * 60_000;
  return { date, offset, startMs, endMs: startMs + 86_400_000 };
}
