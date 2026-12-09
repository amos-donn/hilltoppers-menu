import { handleRatings, type RatingsEnv } from './ratings';
import { getMenuDay, ingestMenu, listMenuDays, menuStats } from './menu';
import { getLeaderboard } from './leaderboard';
import { json, preflight } from './http';

// The menu routes share the ratings database and add the ingest secret.
type Env = RatingsEnv & { MENU_INGEST_TOKEN?: string };

async function handleMenu(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  if (method === 'OPTIONS') return preflight();
  // Read-only, and cached in D1: it never touches a rating.
  if (pathname === '/api/leaderboard' && method === 'GET') return getLeaderboard(request, env);
  if (pathname === '/api/menu/day' && method === 'GET') return getMenuDay(request, env);
  if (pathname === '/api/menu/days' && method === 'GET') return listMenuDays(env);
  if (pathname === '/api/menu/stats' && method === 'GET') return menuStats(env);
  if (pathname === '/api/menu/ingest' && method === 'POST') return ingestMenu(request, env);

  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const menu = await handleMenu(request, env);
      if (menu) return menu;
      return await handleRatings(request, env);
    } catch (error) {
      console.error('[ratings]', error);
      return json({ error: 'Ratings are unavailable. Please try again.' }, 503);
    }
  }
};
