import { handleRatings, type RatingsEnv } from './ratings';
import { getMenuDay, listMenuDays, menuStats, type MenuEnv } from './menu';
import { getLeaderboard, refreshLeaderboards } from './leaderboard';
import { syncMenu } from './sync';
import { refreshSnapshots } from './snapshots';
import { handleVotes, type VotesEnv } from './votes';
import { json, preflight } from './http';

type Env = RatingsEnv & MenuEnv & VotesEnv;

/**
 * The menu sync ticks, twice a day. The pages read `menu-all.json` directly, so
 * D1's copy of the menu only serves other callers and does not need the
 * five-minute refresh it used to have. The tables and the sync stay.
 */
export const MENU_SYNC_CRONS = ['15 5 * * *', '15 15 * * *'];

/**
 * The hours (UTC) the page numbers are rebuilt even when nothing changed:
 * before the school day, at lunch, after lunch, and in the evening. In Vermont
 * daylight time that is 6:00, 11:00, 13:00 and 19:00.
 */
const FIXED_HOURS = [10, 15, 17, 23];

async function handleMenu(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  if (method === 'OPTIONS') return preflight();
  // Read-only, and cached in D1: it never touches a rating. The menu is written
  // by the cron below, so there is no write route to guard.
  if (pathname === '/api/leaderboard' && method === 'GET') return getLeaderboard(request, env);
  if (pathname === '/api/menu/day' && method === 'GET') return getMenuDay(request, env);
  if (pathname === '/api/menu/days' && method === 'GET') return listMenuDays(env);
  if (pathname === '/api/menu/stats' && method === 'GET') return menuStats(env);

  return null;
}

/**
 * The cron's cache work. A tick with nothing to rebuild costs one row read (the
 * dirty flag); a tick after a write rebuilds every page-shaped number in one
 * pass over the ratings. The dish strength fit is rebuilt only at the fixed
 * times, because that fit is the most expensive thing here.
 */
async function refreshCaches(env: Env, now: number): Promise<void> {
  const at = new Date(now);
  const fixed = FIXED_HOURS.includes(at.getUTCHours()) && at.getUTCMinutes() < 5;

  const result = await refreshSnapshots(env, { force: fixed });
  if (result.rebuilt) console.log('[cache]', JSON.stringify(result));

  if (fixed) {
    const built = await refreshLeaderboards(env, now);
    console.log('[leaderboard]', built);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const menu = await handleMenu(request, env);
      if (menu) return menu;
      const votes = await handleVotes(request, env);
      if (votes) return votes;
      return await handleRatings(request, env);
    } catch (error) {
      console.error('[ratings]', error);
      return json({ error: 'Ratings are unavailable. Please try again.' }, 503);
    }
  },

  /**
   * The menu reaches D1 through this cron alone: it reads the public one-day
   * file the Action commits and upserts the dishes and the day. No secret, no
   * token, nothing for the owner to configure.
   *
   * The same cron rebuilds the page numbers. On a tick where no write has
   * landed, that costs one row.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (MENU_SYNC_CRONS.includes(event.cron)) {
      ctx.waitUntil(
        syncMenu(env)
          .then((result) => console.log('[sync]', JSON.stringify(result)))
          .catch((error: unknown) => console.error('[sync]', error))
      );
    }
    ctx.waitUntil(
      refreshCaches(env, Date.now()).catch((error: unknown) => console.error('[cache]', error))
    );
  }
};
