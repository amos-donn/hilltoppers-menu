/**
 * `GET /api/health` — one cheap read of the ratings database, for the monitor.
 *
 * The status tick needs to know whether the database answers at all, without
 * spending a route's worth of rows on the question. This runs `SELECT 1`, which
 * reads no table and no row, and answers `ok: true` only when the database
 * really answered. A failure keeps its own cause so the page can tell a database
 * that cannot be reached from a Worker that is not there.
 */
import { json } from './http';

export interface HealthEnv {
  RATINGS_DB: D1Database;
}

export async function health(env: HealthEnv): Promise<Response> {
  try {
    const row = await env.RATINGS_DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    if (Number(row?.ok) !== 1) {
      return json({ ok: false, error: 'db_unreachable', said: 'the database did not answer SELECT 1' }, 503);
    }
    return json({ ok: true, at: Date.now() }, 200);
  } catch (error) {
    const said = String((error as { message?: string })?.message || error).slice(0, 160);
    return json({ ok: false, error: 'db_unreachable', said }, 503);
  }
}
