/**
 * The route table, shared by the request path and the status checks.
 *
 * The five-minute tick runs these routes in-process, so a status check takes
 * the same code path as a real request: there is no second route list to drift
 * away from this one, and a check that fails is a route that would fail for a
 * visitor too.
 */
import { handleRatings, type RatingsEnv } from './ratings';
import { getMenuDay, listMenuDays, menuStats, type MenuEnv } from './menu';
import { getLeaderboard } from './leaderboard';
import { handleVotes, type VotesEnv } from './votes';
import { preflight } from './http';

export type Env = RatingsEnv & MenuEnv & VotesEnv;

export async function dispatch(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  if (method === 'OPTIONS') return preflight();
  // Read-only, and cached in D1: it never touches a rating. The menu is written
  // by the cron below, so there is no write route to guard.
  if (pathname === '/api/leaderboard' && method === 'GET') return getLeaderboard(request, env);
  if (pathname === '/api/menu/day' && method === 'GET') return getMenuDay(request, env);
  if (pathname === '/api/menu/days' && method === 'GET') return listMenuDays(env);
  if (pathname === '/api/menu/stats' && method === 'GET') return menuStats(env);

  const votes = await handleVotes(request, env);
  if (votes) return votes;
  return await handleRatings(request, env);
}
