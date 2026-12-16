import { dispatch, type Env } from './dispatch';
import { refreshLeaderboards } from './leaderboard';
import { MENU_FILE_URL, syncMenu } from './sync';
import { refreshEarlierVotes, refreshSnapshots } from './snapshots';
import { resetBudget } from './budget';
import { handleStatus, refreshStatus, type StatusEnv, type WorkerEnv } from './status';
import {
  KV_MENU_STATE,
  KV_MENU_SYNCED,
  handleMenuFile,
  menuFileFromState,
  publishMenu,
} from './menu-source';
import { json } from './http';

/**
 * One trigger fires every minute. Minutes divisible by 5 run the status tick;
 * minutes ending in 2 or 7 build the menu from the dining source and publish
 * the public menu file to KV; minutes ending in 4 or 9 sync a new menu day
 * into D1 (a no-op once that day is there); every other minute returns at
 * once. Each job gets its own invocation and CPU budget, without spending an
 * extra cron trigger from the free account's five.
 */
export const MENU_TICK_CRON = '* * * * *';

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

/**
 * The D1 sync reads today's menu from the Worker's KV state, not from GitHub
 * Pages, so a dropped GitHub schedule cannot leave D1 behind. The menu.json
 * URL is intercepted and served from the published state; the archive replay
 * still reads its public file.
 */
function menuFetch(env: WorkerEnv): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.startsWith(MENU_FILE_URL)) {
      try {
        const state = await env.STATUS_KV?.get(KV_MENU_STATE, 'json');
        const file = menuFileFromState(state);
        if (file) {
          return new Response(JSON.stringify(file), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      } catch (error) {
        console.error('[sync] the published menu state could not be read', error);
      }
    }
    return fetch(request);
  };
}

/** Write the published day to D1 once per date; quiet ticks only read two KV keys. */
async function syncPublishedMenu(env: WorkerEnv): Promise<void> {
  if (!env.RATINGS_DB || !env.STATUS_KV) return;
  const state = await env.STATUS_KV.get(KV_MENU_STATE, 'json');
  const date = state && typeof (state as { date?: unknown }).date === 'string' ? (state as { date: string }).date : null;
  if (!date) return;
  if ((await env.STATUS_KV.get(KV_MENU_SYNCED)) === date) return;
  const result = await syncMenu(env, menuFetch(env));
  await env.STATUS_KV.put(KV_MENU_SYNCED, date);
  console.log('[sync-day]', JSON.stringify({ date, ...result }));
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

  // After midnight in Vermont the bundle still holds yesterday's poll numbers.
  // This reads one KV value and recomputes only when the day really rolled.
  await refreshEarlierVotes(env);

  if (fixed) {
    const built = await refreshLeaderboards(env, now);
    console.log('[leaderboard]', built);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    // The status answer is served first and from KV alone, so a spent database
    // quota cannot take the status page down with it.
    const status = await handleStatus(request, env);
    if (status) return status;

    // The public menu file and its build stamp are also KV-only, never D1.
    const menuFile = await handleMenuFile(request, env);
    if (menuFile) return menuFile;

    try {
      return await dispatch(request, env);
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
   *
   * It also runs the status checks, on the tick that is already here, because
   * GitHub's schedule dropped the 15-minute job this repo used to rely on.
   */
  async scheduled(event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    // The every-minute trigger splits into the status tick and the menu build
    // by minute, so neither job pushes the other past the free plan's small
    // per-invocation CPU budget. Odd minutes with no job return at once.
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    if (event.cron === MENU_TICK_CRON && (minute % 10 === 2 || minute % 10 === 7)) {
      ctx.waitUntil(
        publishMenu(env)
          .then((result) => console.log('[menu]', JSON.stringify(result)))
          .catch((error: unknown) => console.error('[menu]', error))
      );
      return;
    }
    if (event.cron === MENU_TICK_CRON && (minute % 10 === 4 || minute % 10 === 9)) {
      ctx.waitUntil(
        syncPublishedMenu(env)
          .then(() => undefined)
          .catch((error: unknown) => console.error('[sync-day]', error))
      );
      return;
    }
    if (event.cron === MENU_TICK_CRON && minute % 5 !== 0) return;

    // A deploy without the KV binding logs an error and leaves the GitHub path
    // as the only writer; it must not stop the cache or menu ticks.
    ctx.waitUntil(
      refreshStatus(env as StatusEnv, Date.now())
        .then((result) => console.log('[status]', JSON.stringify(result)))
        .catch((error: unknown) => console.error('[status]', error))
    );

    // The day's read counter starts at zero. The key is per UTC day, so this is
    // the midnight reset made visible: it writes only when the key is new.
    ctx.waitUntil(
      resetBudget(env)
        .then((result) => {
          if (result?.started) console.log('[budget]', JSON.stringify(result));
        })
        .catch((error: unknown) => console.error('[budget]', error))
    );

    if (MENU_SYNC_CRONS.includes(event.cron)) {
      ctx.waitUntil(
        syncMenu(env, menuFetch(env))
          .then((result) => console.log('[sync]', JSON.stringify(result)))
          .catch((error: unknown) => console.error('[sync]', error))
      );
    }
    ctx.waitUntil(
      refreshCaches(env, Date.now()).catch((error: unknown) => console.error('[cache]', error))
    );
  }
};
