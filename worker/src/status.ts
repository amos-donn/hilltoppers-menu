/**
 * The status checks, run by the Worker's own five-minute tick.
 *
 * GitHub's scheduler is best effort and it dropped this repo's 15-minute status
 * job: the `schedule` event produced no runs at all. So the checks run here,
 * on a tick that already exists, and the result is written to one key in KV and
 * served at `GET /status.json`.
 *
 * Three rules keep the page honest:
 *   - the serving path reads KV and never the database, so a spent D1 read
 *     quota cannot take the status page down with it;
 *   - the checks are the same thirteen the Action runs, by name, so a page
 *     built from either source means the same thing. `scripts/status-lib.js`
 *     owns the list, the classes and the rollup — this file only does the
 *     looking;
 *   - the last check time is the newest check's own `at`, so a tick that stops
 *     makes the page say the checks stopped instead of looking fresh.
 *
 * Nothing here needs a secret or an API key: the Worker reaches the public site
 * and its own routes, and the KV binding is part of the deploy.
 */
import {
  CHECKS,
  SITE_ORIGIN,
  WORKER_ORIGIN,
  advanceStatus,
  checkFailed,
  sortChecks
} from '../../scripts/status-lib.js';
import { dispatch, type Env } from './dispatch';
import { json, preflight } from './http';

/** The tick needs the store. A request may reach a Worker whose deploy predates it. */
export interface StatusEnv extends Env {
  STATUS_KV: KVNamespace;
}

export type WorkerEnv = Env & { STATUS_KV?: KVNamespace };

/** The one key the tick writes and the route reads. */
export const STATUS_KEY = 'status';

const TIMEOUT_MS = 8000;
const TREND_GAP_MS = 3000;
const BODY_KEEP = 200;
const USER_AGENT = 'hilltoppers-status-check (+https://github.com/amos-donn/hilltoppers-menu)';

/** Everything that does not answer is a failure with its reason, never a pass. */
const NO_STORE = { 'Cache-Control': 'no-store' };

export interface Check {
  name: string;
  at: string;
  ok: boolean;
  status: number;
  ms: number;
  body?: string;
  detail?: string;
  content?: boolean;
}

/** The fixed origin the checks aim at, so a test can stub the network. */
export interface StatusDeps {
  fetch?: typeof fetch;
  dispatch?: typeof dispatch;
  /** Overridable so a test does not wait the three seconds out. */
  gapMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const minute = (at: number = Date.now()) => new Date(at).toISOString().slice(0, 16) + 'Z';

/** The hall is in Vermont, so "today" is the school's day, not the UTC day. */
function schoolDay(at: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(at));
}

function reason(error: unknown): string {
  const message = String((error as { message?: string })?.message || error);
  return message.slice(0, BODY_KEEP);
}

function record(
  name: string,
  at: string,
  started: number,
  ok: boolean,
  status: number,
  extra: Partial<Check> = {}
): Check {
  return { name, at, ok, status, ms: Date.now() - started, ...extra };
}

/** One of the three pages on GitHub Pages. */
async function probePage(call: typeof fetch, def: (typeof CHECKS)[number]): Promise<Check> {
  const at = minute();
  const started = Date.now();
  const url = `${SITE_ORIGIN}${def.path}`;
  try {
    const response = await call(url, {
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const body = await response.text();
    const ok = response.status >= 200 && response.status < 300;
    return record(def.name, at, started, ok, response.status, ok ? {} : { body: body.slice(0, BODY_KEEP) });
  } catch (error) {
    return record(def.name, at, started, false, 0, { body: reason(error) });
  }
}

/** One Worker route, called in-process so no subrequest is spent on it. */
async function probeRoute(
  env: Env,
  route: typeof dispatch,
  def: (typeof CHECKS)[number],
  day: string
): Promise<Check> {
  const at = minute();
  const started = Date.now();
  const path = def.dated ? `${def.path}?date=${day}` : def.path;
  try {
    const response = await route(
      new Request(`${WORKER_ORIGIN}${path}`, { headers: { accept: 'application/json' } }),
      env
    );
    const body = await response.text();
    const ok = response.status >= 200 && response.status < 300;
    return record(def.name, at, started, ok, response.status, ok ? {} : { body: body.slice(0, BODY_KEEP) });
  } catch (error) {
    return record(def.name, at, started, false, 0, { body: reason(error) });
  }
}

/**
 * Does the saved menu hold today, with lunch on both lines? `menu.json` is the
 * one-day file the scrape writes, and `menu-all.json` is the file the pages
 * read; both have to be there.
 */
async function probeMenu(call: typeof fetch, day: string): Promise<Check> {
  const at = minute();
  const started = Date.now();
  try {
    const saved = await call(`${SITE_ORIGIN}/menu-all.json`, {
      method: 'HEAD',
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!saved.ok) {
      const detail = `menu-all.json returned ${saved.status}`;
      return record('menu-fresh', at, started, false, saved.status, { content: true, detail });
    }

    const response = await call(`${SITE_ORIGIN}/menu.json`, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) {
      const detail = `menu.json returned ${response.status}`;
      return record('menu-fresh', at, started, false, response.status, { content: true, detail });
    }
    const data = (await response.json()) as { days?: Record<string, { lunch?: Record<string, unknown> }> };
    const today = data && data.days ? data.days[day] : null;
    if (!today) {
      const detail = `menu.json has no day for ${day}`;
      return record('menu-fresh', at, started, false, 200, { content: true, detail });
    }
    const lunch = today.lunch || {};
    const lines = [lunch.classicKitchen, lunch.globalFare].filter(
      (line) => Array.isArray(line) && line.length > 0
    );
    if (lines.length < 2) {
      const detail = `today's lunch (${day}) has dishes on ${lines.length} of 2 lines`;
      return record('menu-fresh', at, started, false, 200, { content: true, detail });
    }
    return record('menu-fresh', at, started, true, 200, { detail: `${day}, lunch on both lines` });
  } catch (error) {
    const detail = `the saved menu could not be read: ${reason(error)}`;
    return record('menu-fresh', at, started, false, 0, { content: true, detail });
  }
}

/**
 * Do the dish scores come back, or does the page have to say "not available"?
 *
 * It asks for the whole catalogue, not today's dishes: a dish keeps its ratings
 * across every day it is served, so "nobody has rated anything today" is a
 * quiet day, not a broken ratings database. Asking for today's scores made this
 * check fail every night and weekend and kept a recovered incident open.
 */
async function probeScores(env: Env, route: typeof dispatch): Promise<Check> {
  const at = minute();
  const started = Date.now();
  const path = '/api/dishes?scope=all';
  try {
    const response = await route(
      new Request(`${WORKER_ORIGIN}${path}`, { headers: { accept: 'application/json' } }),
      env
    );
    const body = await response.text();
    if (response.status < 200 || response.status >= 300) {
      return record('ratings-present', at, started, false, response.status, {
        body: body.slice(0, BODY_KEEP)
      });
    }
    let parsed: { dishes?: { count?: number; average?: number }[] } | null = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    const dishes = parsed && Array.isArray(parsed.dishes) ? parsed.dishes : [];
    const scored = dishes.filter((dish) => Number(dish.count) > 0 || Number(dish.average) > 0);
    if (!scored.length) {
      const detail = `${dishes.length} dishes came back, none carried a score`;
      return record('ratings-present', at, started, false, 200, { content: true, detail });
    }
    return record('ratings-present', at, started, true, 200, {
      detail: `${scored.length} of ${dishes.length} dishes carried a score`
    });
  } catch (error) {
    return record('ratings-present', at, started, false, 0, { body: reason(error) });
  }
}

/**
 * What the tick starts from: the state it wrote last time, or — on the first
 * tick, and after a wiped namespace — the page file the Action has been
 * writing, so the hourly bars back to 2026-09-25 survive the move.
 */
async function readBase(
  env: StatusEnv,
  call: typeof fetch,
  nowMs: number
): Promise<Record<string, unknown> | null> {
  try {
    const stored = await env.STATUS_KV.get(STATUS_KEY, 'json');
    if (stored && Array.isArray((stored as { rows?: unknown[] }).rows)) {
      return stored as Record<string, unknown>;
    }
  } catch (error) {
    console.error('[status] the stored state could not be read', error);
  }
  try {
    const response = await call(`${SITE_ORIGIN}/status-page.json`, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (response.ok) {
      const data = (await response.json()) as { rows?: unknown[] };
      if (data && Array.isArray(data.rows) && data.rows.length) {
        return data as Record<string, unknown>;
      }
    }
  } catch (error) {
    console.error('[status] the site copy could not be read', error, minute(nowMs));
  }
  return null;
}

/**
 * One round of checks, folded into the stored state. A failure is written down
 * and not retried; the next tick is the retry.
 */
export async function refreshStatus(
  env: StatusEnv,
  nowMs: number = Date.now(),
  deps: StatusDeps = {}
): Promise<{ checks: number; failed: number; open: string | null }> {
  const call = deps.fetch ?? fetch;
  const route = deps.dispatch ?? dispatch;
  const day = schoolDay(nowMs);
  const checks: Check[] = [];

  const http = CHECKS.filter((def) => def.kind === 'http');
  const firstPass = http.filter((def) => !def.second);
  const secondPass = http.filter((def) => def.second);

  for (const def of firstPass) {
    checks.push(def.origin === 'site' ? await probePage(call, def) : await probeRoute(env, route, def, day));
  }

  // The early-warning pair: the same two routes again, a few seconds later. A
  // rising time is an amber trend, which is the cheapest signal there is that
  // the database is working harder than it was.
  if (secondPass.length) {
    await sleep(deps.gapMs ?? TREND_GAP_MS);
    for (const def of secondPass) checks.push(await probeRoute(env, route, def, day));
  }

  checks.push(await probeMenu(call, day));
  checks.push(await probeScores(env, route));

  const base = await readBase(env, call, nowMs);
  const at = sortChecks(checks).slice(-1)[0]?.at ?? minute(nowMs);
  const state = advanceStatus(base, { at, checks }, new Date(nowMs));
  await env.STATUS_KV.put(STATUS_KEY, JSON.stringify(state));

  const open = (state as { open?: { id?: string } | null }).open;
  return {
    checks: checks.length,
    failed: checks.filter(checkFailed).length,
    open: open && open.id ? open.id : null
  };
}

/**
 * `GET /status.json`. Reads one KV key and nothing else: no database, no other
 * Worker route, so this answer stands even when the ratings side is down.
 * A missing key is a 404 on purpose, because the page then falls back to its
 * own copy and says how old that copy is.
 */
export async function handleStatus(request: Request, env: WorkerEnv): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname !== '/status.json') return null;
  if (request.method === 'OPTIONS') return preflight();
  if (request.method !== 'GET') return json({ error: 'Only GET is allowed.' }, 405, NO_STORE);

  if (!env.STATUS_KV) {
    return json({ error: 'No status store is set up.' }, 503, NO_STORE);
  }
  try {
    const stored = await env.STATUS_KV.get(STATUS_KEY, 'json');
    if (!stored) return json({ error: 'No status check has run yet.' }, 404, NO_STORE);
    return json(stored, 200, NO_STORE);
  } catch (error) {
    console.error('[status] the status file could not be read', error);
    return json({ error: 'The status file could not be read.' }, 503, NO_STORE);
  }
}
