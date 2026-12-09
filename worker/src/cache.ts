/**
 * The page cache, and the one dirty flag behind it.
 *
 * Every number a page shows is written to `snapshot_cache` by the cron, and a
 * read route fetches one row from it. Rows read is what the free plan counts,
 * so a read route must never aggregate a table to answer: it reads the row it
 * needs and says how old that row is.
 *
 * A write does not rebuild anything. It stamps `cache_state.dirty_at` (one
 * row), and the five-minute cron rebuilds when the stamp is newer than the last
 * build. That keeps a write cheap and keeps the rebuild to at most one every
 * few minutes, whatever the number of writers.
 *
 * Nothing here is served without an `asOf`. A reader must be able to tell a
 * number from a minute ago from a number from an hour ago.
 */

import { json } from './http';

export interface CacheEnv {
  RATINGS_DB: D1Database;
  /**
   * The KV namespace the status checks use. The cron writes the last good page
   * data here, so a read route can still answer on a day the database's free
   * allowance is spent.
   */
  STATUS_KV?: KVNamespace;
}

/** A number older than this is still served, but it is marked stale. */
export const PAGE_FRESH_MS = 5 * 60 * 1000;

/** How long a browser may reuse a page-shaped response. */
export const PAGE_MAX_AGE_SECONDS = 60;

export interface Snapshot {
  payload: Record<string, unknown>;
  computedAt: number;
}

export interface CacheState {
  dirtyAt: number;
  builtAt: number;
  boardAt: number;
  catalogDirty: boolean;
}

/** Read routes send this, so one page view does not buy the same row twice. */
export function pageCacheHeaders(): Record<string, string> {
  return { 'Cache-Control': `public, max-age=${PAGE_MAX_AGE_SECONDS}` };
}

/**
 * The age a number is served with. `asOf` is the moment it was computed, and
 * `stale` says whether that is outside the freshness window. A page can show
 * the age; nothing is ever presented as live when it is not.
 */
export function freshness(computedAt: number, now: number = Date.now()): {
  asOf: string;
  ageSeconds: number;
  stale: boolean;
} {
  const ageMs = Math.max(0, now - computedAt);
  return {
    asOf: new Date(computedAt).toISOString(),
    ageSeconds: Math.round(ageMs / 1000),
    stale: ageMs > PAGE_FRESH_MS
  };
}

/** One page-shaped answer, or null when the cron has not written it yet. */
export async function readSnapshot(env: CacheEnv, key: string): Promise<Snapshot | null> {
  const row = await env.RATINGS_DB.prepare(
    'SELECT payload, computed_at FROM snapshot_cache WHERE key = ?'
  )
    .bind(key)
    .first<{ payload: string; computed_at: number }>();
  if (!row) return null;
  try {
    return {
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      computedAt: Number(row.computed_at) || 0
    };
  } catch {
    // A half-written row is treated as no row: the caller recomputes it once.
    return null;
  }
}

export async function writeSnapshot(
  env: CacheEnv,
  key: string,
  payload: unknown,
  computedAt: number
): Promise<void> {
  await writeSnapshots(env, [{ key, payload }], computedAt);
}

export async function writeSnapshots(
  env: CacheEnv,
  rows: { key: string; payload: unknown }[],
  computedAt: number
): Promise<void> {
  if (!rows.length) return;
  // D1 caps an invocation at a small number of statements on the free plan, so
  // the rows go in batches rather than one statement each.
  const statements = rows.map((row) =>
    env.RATINGS_DB.prepare(
      `INSERT INTO snapshot_cache (key, payload, computed_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         payload = excluded.payload,
         computed_at = excluded.computed_at`
    ).bind(row.key, JSON.stringify(row.payload), computedAt)
  );
  for (let i = 0; i < statements.length; i += 24) {
    await env.RATINGS_DB.batch(statements.slice(i, i + 24));
  }
}

export async function readCacheState(env: CacheEnv): Promise<CacheState> {
  const row = await env.RATINGS_DB.prepare(
    'SELECT dirty_at, built_at, board_at, catalog_dirty FROM cache_state WHERE id = ?'
  )
    .bind('ratings')
    .first<{ dirty_at: number; built_at: number; board_at: number; catalog_dirty: number }>();
  return {
    dirtyAt: Number(row?.dirty_at) || 0,
    builtAt: Number(row?.built_at) || 0,
    boardAt: Number(row?.board_at) || 0,
    catalogDirty: Boolean(Number(row?.catalog_dirty))
  };
}

/**
 * A rating, a vote or a catalogue write changes the numbers on the pages. This
 * stamps the time; it never rebuilds anything, so a write costs one row.
 */
export async function markRatingsDirty(
  env: CacheEnv,
  options: { catalog?: boolean } = {}
): Promise<void> {
  await env.RATINGS_DB.prepare(
    `INSERT INTO cache_state (id, dirty_at, built_at, board_at, catalog_dirty)
       VALUES ('ratings', ?, 0, 0, ?)
     ON CONFLICT (id) DO UPDATE SET
       dirty_at = excluded.dirty_at,
       catalog_dirty = MAX(catalog_dirty, excluded.catalog_dirty)`
  )
    .bind(Date.now(), options.catalog ? 1 : 0)
    .run();
}

/** The cron's record of when it last rebuilt, and that the catalogue is read. */
export async function markCacheBuilt(
  env: CacheEnv,
  builtAt: number,
  options: { catalog?: boolean; board?: boolean } = {}
): Promise<void> {
  await env.RATINGS_DB.prepare(
    `INSERT INTO cache_state (id, dirty_at, built_at, board_at, catalog_dirty)
       VALUES ('ratings', 0, ?, ?, 0)
     ON CONFLICT (id) DO UPDATE SET
       built_at = excluded.built_at,
       board_at = MAX(board_at, ?),
       catalog_dirty = 0`
  )
    .bind(builtAt, options.board ? builtAt : 0, options.board ? builtAt : 0)
    .run();
}

/** A page-shaped JSON answer: the payload, its age, and the cache headers. */
export function cachedJson(
  payload: Record<string, unknown>,
  computedAt: number,
  status = 200
): Response {
  return json({ ...payload, ...freshness(computedAt) }, status, pageCacheHeaders());
}
