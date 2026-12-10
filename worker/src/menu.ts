/**
 * The menu itself, held in D1.
 *
 * `menu.json` used to carry every dish's nutrition, allergens and ingredients
 * for 82 days, which grew to 559 KB and was polled by the embed. The record
 * now lives here: one row per dish keyed by the source's own dish id, and one
 * row per day holding that day's ordered dish ids. The page reads a single day
 * in one request, and the static file is only a one-day fallback.
 *
 * Dishes are keyed by the source id (the GUID in `data-recipe-identifier`), not
 * by name, so renaming a dish updates it instead of creating a second record.
 */

import { json } from './http';
import { schoolOffset, schoolToday } from './shared';

export interface MenuEnv {
  RATINGS_DB: D1Database;
  /**
   * Where the public one-day file and the history archive live. They default to
   * the Pages site, so nothing has to be set; the overrides exist so the tests
   * and a local run can point the sync somewhere else.
   */
  MENU_FILE_URL?: string;
  MENU_ARCHIVE_URL?: string;
}

const MEALS = ['breakfast', 'lunch', 'dinner'] as const;
const STATIONS = ['globalFare', 'classicKitchen'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS_PER_WRITE = 60;
const MAX_DISHES_PER_WRITE = 4000;
const MAX_ID_LENGTH = 80;
const MAX_NAME_LENGTH = 200;

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS menu_dishes (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     station TEXT,
     meal TEXT,
     section TEXT,
     portion TEXT,
     nutrients TEXT NOT NULL DEFAULT '[]',
     labels TEXT NOT NULL DEFAULT '[]',
     ingredients TEXT NOT NULL DEFAULT '[]',
     first_seen TEXT NOT NULL,
     last_seen TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS menu_days (
     date TEXT PRIMARY KEY,
     payload TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  // What the last sync did. One short row, so the cron's work can be checked
  // from outside without a log: a failed run leaves its error here.
  `CREATE TABLE IF NOT EXISTS menu_sync (
     id TEXT PRIMARY KEY,
     at TEXT NOT NULL,
     body TEXT NOT NULL
   )`
];

// D1 caps a query at 100 bound parameters and this Worker may be on the plan
// that caps an invocation at 50 queries, so a day's dishes go in as multi-row
// inserts of eight (88 parameters) rather than one statement per dish.
const DISH_COLUMNS = 11;
const DISHES_PER_INSERT = 8;

let schemaReady = false;

/**
 * `wrangler deploy` does not run `schema.sql`, and this Worker has no
 * migration step, so the tables are created on first use. The statements are
 * idempotent; the flag just keeps a warm isolate from repeating them.
 */
export async function ensureMenuSchema(env: MenuEnv): Promise<void> {
  if (schemaReady) return;
  for (const sql of SCHEMA_SQL) await env.RATINGS_DB.prepare(sql).run();
  schemaReady = true;
}

/** Exposed so the tests can run the statements against a fresh database. */
export function menuSchemaStatements(): string[] {
  return [...SCHEMA_SQL];
}

function clampDate(value: unknown): string | null {
  return typeof value === 'string' && DATE_RE.test(value) ? value : null;
}

/**
 * The school day, not the UTC day. Callers pass their own local date and UTC
 * offset, the same way the ratings endpoints do, because at 8pm Eastern the UTC
 * date has already rolled over.
 */
function resolveDate(url: URL): string {
  const explicit = clampDate(url.searchParams.get('date'));
  if (explicit) return explicit;
  const rawOffset = url.searchParams.get('offset');
  const parsed = Number(rawOffset);
  // A caller that names no zone is read on the hall's clock, so the menu does
  // not jump to tomorrow at 7pm local while the rest of the site is still on
  // today.
  const offset = rawOffset !== null && Number.isFinite(parsed)
    ? Math.max(-840, Math.min(840, parsed))
    : schoolOffset();
  const now = new Date(Date.now() - offset * 60_000);
  return now.toISOString().slice(0, 10);
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function asJson(value: unknown): string {
  return JSON.stringify(Array.isArray(value) ? value : []);
}

/** One dish from the file, or null when it cannot be stored. */
function readDish(raw: unknown): {
  id: string;
  name: string;
  section: string | null;
  portion: string | null;
  nutrients: string;
  labels: string;
  ingredients: string;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const id = cleanText(record.id, MAX_ID_LENGTH);
  const name = cleanText(record.name, MAX_NAME_LENGTH);
  if (!id || !name) return null;
  return {
    id,
    name,
    section: cleanText(record.section, MAX_NAME_LENGTH),
    portion: cleanText(record.portion, 120),
    nutrients: asJson(record.nutrients),
    labels: asJson(record.labels),
    ingredients: asJson(record.ingredients)
  };
}

/** One day's ordered dish ids, or null when the day is not usable. */
function readDay(raw: unknown): { date: string; meals: Record<string, Record<string, string[]>> } | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const date = clampDate(record.date);
  if (!date || !record.meals || typeof record.meals !== 'object') return null;

  const meals: Record<string, Record<string, string[]>> = {};
  for (const meal of MEALS) {
    const entry = (record.meals as Record<string, unknown>)[meal];
    if (!entry || typeof entry !== 'object') continue;
    const stations: Record<string, string[]> = {};
    for (const station of STATIONS) {
      const items = (entry as Record<string, unknown>)[station];
      if (!Array.isArray(items)) continue;
      const ids: string[] = [];
      for (const item of items) {
        const id =
          typeof item === 'string'
            ? cleanText(item, MAX_ID_LENGTH)
            : cleanText((item as Record<string, unknown>)?.id, MAX_ID_LENGTH);
        if (id) ids.push(id);
      }
      stations[station] = ids;
    }
    if (Object.keys(stations).length) meals[meal] = stations;
  }
  return { date, meals };
}

/**
 * Writes one read of the menu into D1. Every dish is upserted by its source
 * id, so a dish seen again is updated rather than duplicated, and a renamed
 * dish keeps its row (and therefore its ratings entry).
 *
 * There is no HTTP route to this. The only caller is the scheduled sync, which
 * reads the public one-day file the Action commits, so nothing outside this
 * Worker can write the menu.
 */
export async function storeMenu(
  env: MenuEnv,
  body: { days?: unknown; dishes?: unknown }
): Promise<{ days: number; dishes: number; statements: number }> {
  const rawDays = Array.isArray(body?.days) ? body.days : [];
  const rawDishes = Array.isArray(body?.dishes) ? body.dishes : [];

  const days = rawDays
    .slice(0, MAX_DAYS_PER_WRITE)
    .map(readDay)
    .filter((day): day is NonNullable<typeof day> => day !== null);
  const dishes = rawDishes
    .slice(0, MAX_DISHES_PER_WRITE)
    .map(readDish)
    .filter((dish): dish is NonNullable<typeof dish> => dish !== null);

  days.sort((a, b) => a.date.localeCompare(b.date));
  await ensureMenuSchema(env);

  // A dish's first and last sighting come from the days in this request, and so
  // does the station and meal it was last served under (kept on its row so the
  // table reads on its own; the day payload stays the record of what was where).
  const span = new Map<string, { first: string; last: string; meal: string; station: string }>();
  for (const day of days) {
    for (const [meal, stations] of Object.entries(day.meals)) {
      for (const [station, ids] of Object.entries(stations)) {
        for (const id of ids) {
          const seen = span.get(id);
          if (!seen) span.set(id, { first: day.date, last: day.date, meal, station });
          else {
            if (day.date < seen.first) seen.first = day.date;
            if (day.date >= seen.last) {
              seen.last = day.date;
              seen.meal = meal;
              seen.station = station;
            }
          }
        }
      }
    }
  }

  const today = schoolToday();
  const rows: Array<Array<string | null>> = [];
  for (const dish of dishes) {
    const seen = span.get(dish.id);
    if (!seen && !days.length) continue;
    const first = seen?.first ?? today;
    rows.push([
      dish.id,
      dish.name,
      seen?.station ?? null,
      seen?.meal ?? null,
      dish.section,
      dish.portion,
      dish.nutrients,
      dish.labels,
      dish.ingredients,
      first,
      seen?.last ?? first
    ]);
  }

  const statements = [];
  const values = `(${Array(DISH_COLUMNS).fill('?').join(', ')})`;
  for (let index = 0; index < rows.length; index += DISHES_PER_INSERT) {
    const chunk = rows.slice(index, index + DISHES_PER_INSERT);
    statements.push(
      env.RATINGS_DB.prepare(
        `INSERT INTO menu_dishes (id, name, station, meal, section, portion, nutrients, labels, ingredients, first_seen, last_seen)
         VALUES ${chunk.map(() => values).join(', ')}
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           station = COALESCE(excluded.station, menu_dishes.station),
           meal = COALESCE(excluded.meal, menu_dishes.meal),
           section = COALESCE(excluded.section, menu_dishes.section),
           portion = COALESCE(excluded.portion, menu_dishes.portion),
           nutrients = excluded.nutrients,
           labels = excluded.labels,
           ingredients = excluded.ingredients,
           first_seen = MIN(menu_dishes.first_seen, excluded.first_seen),
           last_seen = MAX(menu_dishes.last_seen, excluded.last_seen)`
      ).bind(...chunk.flat())
    );
  }

  const now = Date.now();
  for (const day of days) {
    statements.push(
      env.RATINGS_DB.prepare(
        // `updated_at` only moves when the day really changed. The widget
        // re-renders when it sees a new timestamp, so bumping it on every run
        // would redraw the menu every five minutes for no reason.
        `INSERT INTO menu_days (date, payload, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           payload = excluded.payload,
           updated_at = CASE
             WHEN menu_days.payload = excluded.payload THEN menu_days.updated_at
             ELSE excluded.updated_at
           END`
      ).bind(day.date, JSON.stringify(day.meals), now)
    );
  }

  if (statements.length) await env.RATINGS_DB.batch(statements);

  return { days: days.length, dishes: rows.length, statements: statements.length };
}

/** One day's menu with the detail a dish card needs, in a single request. */
export async function getMenuDay(request: Request, env: MenuEnv): Promise<Response> {
  const url = new URL(request.url);
  const date = resolveDate(url);
  await ensureMenuSchema(env);

  const row = await env.RATINGS_DB.prepare(
    'SELECT payload, updated_at FROM menu_days WHERE date = ?'
  )
    .bind(date)
    .first<{ payload: string; updated_at: number }>();

  if (!row) return json({ date, days: {}, dishes: {} }, 200);

  // The widget polls every 15 seconds. Given the stamp it already holds, an
  // unchanged day costs one small reply instead of the whole day again.
  const since = Number(url.searchParams.get('since'));
  if (Number.isFinite(since) && since > 0 && since === row.updated_at) {
    return json({ date, unchanged: true, stamp: row.updated_at }, 200);
  }

  let meals: Record<string, Record<string, string[]>>;
  try {
    meals = JSON.parse(row.payload) as Record<string, Record<string, string[]>>;
  } catch {
    return json({ date, days: {}, dishes: {} }, 200);
  }

  const ids = [...new Set(Object.values(meals).flatMap((stations) => Object.values(stations).flat()))];

  const dishes: Record<string, unknown> = {};
  const byId = new Map<string, { name: string; detail: Record<string, unknown> }>();
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const result = await env.RATINGS_DB.prepare(
      `SELECT id, name, section, portion, nutrients, labels, ingredients
         FROM menu_dishes WHERE id IN (${placeholders})`
    )
      .bind(...ids)
      .all<{
        id: string;
        name: string;
        section: string | null;
        portion: string | null;
        nutrients: string;
        labels: string;
        ingredients: string;
      }>();

    for (const record of result.results ?? []) {
      byId.set(record.id, { name: record.name, detail: record });
    }
  }

  const ordered: Record<string, Record<string, string[]>> = {};
  for (const [meal, stations] of Object.entries(meals)) {
    ordered[meal] = {};
    for (const [station, stationIds] of Object.entries(stations)) {
      ordered[meal][station] = [];
      for (const id of stationIds) {
        const entry = byId.get(id);
        if (!entry) continue;
        ordered[meal][station].push(entry.name);
        if (dishes[entry.name]) continue;
        const detail = entry.detail;
        dishes[entry.name] = {
          name: entry.name,
          section: detail.section,
          portion: detail.portion,
          nutrients: safeParse(detail.nutrients),
          labels: safeParse(detail.labels),
          ingredients: safeParse(detail.ingredients)
        };
      }
    }
  }

  return json(
    {
      date,
      updatedAt: new Date(row.updated_at).toISOString(),
      stamp: row.updated_at,
      days: { [date]: ordered },
      dishes
    },
    200
  );
}

function safeParse(value: unknown): unknown[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The dates the widget's day arrows can step through. */
export async function listMenuDays(env: MenuEnv): Promise<Response> {
  await ensureMenuSchema(env);
  const result = await env.RATINGS_DB.prepare('SELECT date FROM menu_days ORDER BY date').all<{
    date: string;
  }>();
  const days = (result.results ?? []).map((row) => row.date);
  return json({ days }, 200);
}

/** How much is in D1, and what the last sync did, so it can be checked from outside. */
export async function menuStats(env: MenuEnv): Promise<Response> {
  await ensureMenuSchema(env);
  const [dishes, days, sync] = await env.RATINGS_DB.batch([
    env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_dishes'),
    env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days'),
    env.RATINGS_DB.prepare('SELECT at, body FROM menu_sync WHERE id = ?').bind('menu')
  ]);
  const count = (result: unknown): number => {
    const rows = (result as { results?: Array<{ n: number }> }).results ?? [];
    return Number(rows[0]?.n) || 0;
  };
  const syncRow = ((sync as { results?: Array<{ at: string; body: string }> }).results ?? [])[0];
  let lastSync: unknown = null;
  if (syncRow) {
    try {
      lastSync = { at: syncRow.at, ...(JSON.parse(syncRow.body) as Record<string, unknown>) };
    } catch {
      lastSync = { at: syncRow.at, body: syncRow.body };
    }
  }
  return json({ dishes: count(dishes), days: count(days), lastSync }, 200);
}

/** Records what a sync did, so the next run and the outside world can see it. */
export async function recordSync(env: MenuEnv, body: Record<string, unknown>): Promise<void> {
  await ensureMenuSchema(env);
  await env.RATINGS_DB.prepare(
    `INSERT INTO menu_sync (id, at, body) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET at = excluded.at, body = excluded.body`
  )
    .bind('menu', new Date().toISOString(), JSON.stringify(body))
    .run();
}

/** The last sync's record, or null when it has never run. */
export async function readSync(env: MenuEnv): Promise<Record<string, unknown> | null> {
  await ensureMenuSchema(env);
  const row = await env.RATINGS_DB.prepare('SELECT body FROM menu_sync WHERE id = ?')
    .bind('menu')
    .first<{ body: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}
