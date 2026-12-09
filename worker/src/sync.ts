/**
 * Fills D1 from the public menu file.
 *
 * The GitHub Action commits `menu.json` — one day, with nutrition, labels and
 * ingredients — to the Pages site. A cron on this Worker reads that file and
 * writes it through `storeMenu`, the same code the old HTTP ingest used. The
 * owner has no secret, no token and no command to run.
 *
 * The first run against an empty database also replays
 * `scripts/archive/menu-history.json.gz`, so the dates the widget could
 * already browse survive a fresh database.
 */

import { ensureMenuSchema, readSync, recordSync, storeMenu, type MenuEnv } from './menu';

export const MENU_FILE_URL = 'https://amos-donn.github.io/hilltoppers-menu/menu.json';
export const MENU_ARCHIVE_URL =
  'https://amos-donn.github.io/hilltoppers-menu/scripts/archive/menu-history.json.gz';

const MEALS = ['breakfast', 'lunch', 'dinner'] as const;
const STATIONS = ['globalFare', 'classicKitchen'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A day is one statement and its dishes are a few multi-row inserts, so ten
// days a run keeps the whole sync well inside a small per-invocation query
// budget. The next cron tick carries on with the dates still missing.
const REPLAY_DAYS_PER_RUN = 10;
const FETCH_TIMEOUT_MS = 20_000;

export interface MenuDayRecord {
  date: string;
  meals: Record<string, Record<string, string[]>>;
}

export interface MenuPayload {
  days: MenuDayRecord[];
  dishes: Array<Record<string, unknown>>;
}

export interface SyncResult {
  /** The one-day file was read and written. */
  file: boolean;
  /** This run also wrote some archived days. */
  replayed: boolean;
  days: number;
  dishes: number;
  /** Archived days still missing from D1 after this run. */
  pending: number;
  /** How many days the archive holds, once it has been read. */
  archiveDays?: number;
  /** What stopped this run, when something did. */
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The dish record the Worker stores, from whatever detail the file carries. */
function detailFor(
  id: string,
  name: string,
  known: Record<string, unknown> | undefined
): Record<string, unknown> {
  return {
    id,
    name,
    section: text(known?.section),
    portion: text(known?.portion),
    nutrients: list(known?.nutrients),
    labels: list(known?.labels),
    ingredients: list(known?.ingredients)
  };
}

/**
 * The archive predates dish ids in the file, so a stable id is derived from the
 * only identity it had: the name. The rule matches the one the old backfill
 * used, so a replayed dish lands on the row it already had.
 */
export function legacyId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `legacy-${slug}`;
}

function noteId(id: string, name: string, runner: Map<string, Record<string, unknown>>, known: unknown) {
  if (runner.has(id)) return;
  runner.set(id, detailFor(id, name, asRecord(known) ?? undefined));
}

/**
 * The one-day file, turned into what the Worker stores.
 *
 * `days` is `{ date: { meal: { station: [{ id, name }] } } }` and `dishes` is a
 * name-keyed map of the detail a card needs. A day whose items are bare names
 * still works; the name is then also the id.
 */
export function payloadFromFile(file: unknown): MenuPayload | null {
  const root = asRecord(file);
  const rawDays = asRecord(root?.days);
  if (!root || !rawDays) return null;

  const known = asRecord(root.dishes) ?? {};
  const days: MenuDayRecord[] = [];
  const dishes = new Map<string, Record<string, unknown>>();

  for (const [date, rawDay] of Object.entries(rawDays)) {
    if (!DATE_RE.test(date)) continue;
    const day = asRecord(rawDay);
    if (!day) continue;

    const meals: Record<string, Record<string, string[]>> = {};
    for (const meal of MEALS) {
      const stations = asRecord(day[meal]);
      if (!stations) continue;
      const ordered: Record<string, string[]> = {};
      for (const station of STATIONS) {
        const items = stations[station];
        if (!Array.isArray(items)) continue;
        const ids: string[] = [];
        for (const item of items) {
          const entry = asRecord(item);
          const name = typeof item === 'string' ? text(item) : text(entry?.name);
          const id = typeof item === 'string' ? name : text(entry?.id) ?? name;
          if (!id || !name) continue;
          ids.push(id);
          noteId(id, name, dishes, known[id] ?? known[name]);
        }
        if (ids.length) ordered[station] = ids;
      }
      if (Object.keys(ordered).length) meals[meal] = ordered;
    }
    if (Object.keys(meals).length) days.push({ date, meals });
  }

  if (!days.length) return null;
  return { days, dishes: [...dishes.values()] };
}

/**
 * The pre-D1 history file, in the same shape as the one-day file but with bare
 * names. Only read when the database is empty.
 */
export function payloadFromArchive(archive: unknown): MenuPayload | null {
  const root = asRecord(archive);
  const rawDays = asRecord(root?.days);
  if (!root || !rawDays) return null;

  const known = asRecord(root.dishes) ?? {};
  const days: MenuDayRecord[] = [];
  const dishes = new Map<string, Record<string, unknown>>();

  for (const date of Object.keys(rawDays).sort()) {
    if (!DATE_RE.test(date)) continue;
    const day = asRecord(rawDays[date]);
    if (!day) continue;

    const meals: Record<string, Record<string, string[]>> = {};
    for (const meal of MEALS) {
      const stations = asRecord(day[meal]);
      if (!stations) continue;
      const ordered: Record<string, string[]> = {};
      for (const station of STATIONS) {
        const items = stations[station];
        if (!Array.isArray(items)) continue;
        const ids: string[] = [];
        for (const item of items) {
          const entry = asRecord(item);
          const name = typeof item === 'string' ? text(item) : text(entry?.name);
          if (!name) continue;
          const id = legacyId(name);
          ids.push(id);
          noteId(id, name, dishes, known[name]);
        }
        if (ids.length) ordered[station] = ids;
      }
      if (Object.keys(ordered).length) meals[meal] = ordered;
    }
    if (Object.keys(meals).length) days.push({ date, meals });
  }

  if (!days.length) return null;
  return { days, dishes: [...dishes.values()] };
}

async function gunzip(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function readJson(url: string, fetchImpl: typeof fetch, gzipped: boolean): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: { 'user-agent': 'hilltoppers-menu-sync' },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const raw = await response.arrayBuffer();
    const bytes = gzipped ? await gunzip(raw) : raw;
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    clearTimeout(timer);
  }
}

async function dayCount(env: MenuEnv): Promise<number> {
  const row = await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM menu_days').first<{ n: number }>();
  return Number(row?.n) || 0;
}

async function knownDates(env: MenuEnv): Promise<Set<string>> {
  const result = await env.RATINGS_DB.prepare('SELECT date FROM menu_days').all<{ date: string }>();
  return new Set((result.results ?? []).map((row) => row.date));
}

/**
 * Reads the public one-day file into D1, then any archived days D1 is still
 * missing.
 *
 * The file URL is cache-busted: Pages can serve a minute-old copy, and a sync
 * that keeps reading the previous day would never move on. Because a Worker
 * invocation has a query budget, the history goes in ten days per run and the
 * next cron tick carries on — so a fresh database fills itself over a few
 * ticks, with nothing to run by hand.
 */
export async function syncMenu(env: MenuEnv, fetchImpl: typeof fetch = fetch): Promise<SyncResult> {
  await ensureMenuSchema(env);
  const result: SyncResult = { file: false, replayed: false, days: 0, dishes: 0, pending: 0 };

  try {
    // The one-day file first, so today's menu is never behind the history.
    const fileUrl = env.MENU_FILE_URL ?? MENU_FILE_URL;
    const separator = fileUrl.includes('?') ? '&' : '?';
    const file = await readJson(`${fileUrl}${separator}t=${Date.now()}`, fetchImpl, false);
    const payload = payloadFromFile(file);
    if (!payload) throw new Error('the menu file has no usable days');
    const stored = await storeMenu(env, payload);
    result.file = true;
    result.days += stored.days;
    result.dishes = stored.dishes;

    // The archive, only while D1 is short of the days it holds. Once every day
    // is there, no run reads it again. A broken archive costs the history, not
    // today's menu, so its failure is recorded and the run still counts.
    const last = await readSync(env);
    const archiveDays = Number(last?.archiveDays) || 0;
    if (!archiveDays || (await dayCount(env)) < archiveDays) {
      try {
        const archive = await readJson(env.MENU_ARCHIVE_URL ?? MENU_ARCHIVE_URL, fetchImpl, true);
        const history = payloadFromArchive(archive);
        if (!history) throw new Error('the archive has no usable days');
        result.archiveDays = history.days.length;

        const known = await knownDates(env);
        const missing = history.days.filter((day) => !known.has(day.date));
        result.pending = missing.length;
        if (missing.length) {
          const days = missing.slice(0, REPLAY_DAYS_PER_RUN);
          const ids = new Set(
            days.flatMap((day) => Object.values(day.meals).flatMap((stations) => Object.values(stations).flat()))
          );
          const replayed = await storeMenu(env, {
            days,
            dishes: history.dishes.filter((dish) => ids.has(String(dish.id)))
          });
          result.days += replayed.days;
          result.dishes += replayed.dishes;
          result.replayed = true;
          result.pending -= days.length;
        }
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
    } else {
      result.archiveDays = archiveDays;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    await recordSync(env, { ...result }).catch(() => undefined);
    throw error;
  }

  await recordSync(env, { ...result }).catch((error: unknown) => {
    console.error('[sync] could not record the run:', error);
  });
  return result;
}
