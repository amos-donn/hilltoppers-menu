/**
 * The route table, shared by the request path and the status checks.
 *
 * The five-minute tick runs these routes in-process, so a status check takes
 * the same code path as a real request: there is no second route list to drift
 * away from this one, and a check that fails is a route that would fail for a
 * visitor too.
 *
 * The day's read budget is checked here too, in front of that one route list:
 * every request is charged the rows its route reads, and once the counter passes
 * the guard a read route answers from the last good page data in KV instead of
 * calling the database. Writes are never guarded.
 */
import { handleRatings, type RatingsEnv } from './ratings';
import { getMenuDay, listMenuDays, menuStats, type MenuEnv } from './menu';
import { getLeaderboard } from './leaderboard';
import { health } from './health';
import { handleVotes, type VotesEnv } from './votes';
import { preflight } from './http';
import {
  earlierAnswer,
  readBudget,
  readEarlier,
  rowsFor,
  spend,
  type Budget,
  type BudgetEnv
} from './budget';

export type Env = RatingsEnv & MenuEnv & VotesEnv & BudgetEnv;

export interface DispatchOptions {
  /**
   * The tick's own budget answer. It reads the counter once for the whole round
   * of checks, and each check then pays no KV read of its own. The rows a check
   * reads are still charged, by `spend` below.
   */
  budget?: Budget;
}

export async function dispatch(
  request: Request,
  env: Env,
  options: DispatchOptions = {}
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  if (method === 'OPTIONS') return preflight();

  // One KV read, and only a read route can be answered from the bundle: a vote
  // or a rating must reach the database even on the day the allowance is spent.
  const budget = options.budget ?? (await readBudget(env));
  if (method === 'GET' && budget.tripped) {
    const earlier = await readEarlier(env);
    const answer = earlier ? earlierAnswer(request, earlier, budget) : null;
    if (answer) return answer;
  }

  try {
    // One cheap read of the database, for the monitor: no table, no row. It is
    // answered like any other route, so a spent quota shows up here too.
    if (pathname === '/api/health' && method === 'GET') return await health(env);

    // Read-only, and cached in D1: it never touches a rating. The menu is written
    // by the cron below, so there is no write route to guard.
    if (pathname === '/api/leaderboard' && method === 'GET') return await getLeaderboard(request, env);
    if (pathname === '/api/menu/day' && method === 'GET') return await getMenuDay(request, env);
    if (pathname === '/api/menu/days' && method === 'GET') return await listMenuDays(env);
    if (pathname === '/api/menu/stats' && method === 'GET') return await menuStats(env);

    const votes = await handleVotes(request, env);
    if (votes) return votes;
    return await handleRatings(request, env);
  } finally {
    // Charged whatever the answer: a route that failed still read its rows.
    await spend(env, rowsFor(method, pathname));
  }
}
