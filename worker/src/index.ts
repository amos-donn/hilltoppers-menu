import { handleRatings, type RatingsEnv } from './ratings';
import { getMenuDay, listMenuDays, menuStats, type MenuEnv } from './menu';
import { getLeaderboard } from './leaderboard';
import { syncMenu } from './sync';
import { handleVotes, type VotesEnv } from './votes';
import { json, preflight } from './http';

type Env = RatingsEnv & MenuEnv & VotesEnv;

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
   */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      syncMenu(env)
        .then((result) => console.log('[sync]', JSON.stringify(result)))
        .catch((error: unknown) => console.error('[sync]', error))
    );
  }
};
