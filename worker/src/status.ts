/**
 * The status checks, run by the Worker's own five-minute tick.
 *
 * GitHub's scheduler is best effort and it dropped this repo's 15-minute status
 * job: the `schedule` event produced no runs at all. So the checks run here, on
 * a tick that already exists, and the result is written to one key in KV and
 * served at `GET /status.json`.
 *
 * Four rules keep the page honest:
 *   - the serving path reads KV and never the database, so a spent D1 read
 *     quota cannot take the status page down with it;
 *   - the checks are the shared list in `scripts/status-lib.js`, and the probes
 *     run here too, so the Worker and the GitHub job mean the same thing by
 *     every check;
 *   - a failure is looked at a second time a minute later, and only a failure
 *     that repeats opens an incident;
 *   - the last check time is the newest check's own `at`, so a tick that stops
 *     makes the page say the checks stopped instead of looking fresh.
 *
 * Nothing here needs a secret or an API key: the Worker reaches the public site
 * and its own routes, and the KV binding is part of the deploy.
 */
import {
  CONFIRM_MS,
  STALE_MS,
  WORKER_ORIGIN,
  advanceStatus,
  checkFailed,
  runChecks,
  sortChecks,
} from '../../scripts/status-lib.js';
import { dispatch, type Env } from './dispatch';
import { readBudget, type BudgetEnv } from './budget';
import { corsHeaders, json, preflight } from './http';
import { handleMenuFile } from './menu-source';

/** The tick needs the store. A request may reach a Worker whose deploy predates it. */
export interface StatusEnv extends Env {
  STATUS_KV: KVNamespace;
}

export type WorkerEnv = Env & { STATUS_KV?: KVNamespace };

/** The one key the tick writes and the route reads. */
export const STATUS_KEY = 'status';

/**
 * How long the answer is kept in memory.
 *
 * A page view used to cost one KV read here, and the banner asks with
 * `cache: 'no-store'`, so a browser cache could not help. The file changes
 * every five minutes and the banner is happy with an answer five minutes old,
 * so half a minute in memory is safe and a burst of visitors shares one read.
 * The response still says `no-store`: a browser always asks, and the Worker
 * answers from memory without touching KV.
 */
const STATUS_MEMO_MS = 30 * 1000;
let served: { body: string; at: number } | null = null;

/** Tests only: forget the answer kept in memory. */
export function resetStatusCache(): void {
  served = null;
}

const BODY_KEEP = 200;
const SITE_ORIGIN = 'https://amos-donn.github.io/hilltoppers-menu';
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
  reason?: string;
  pages?: string[];
  confirmed?: boolean;
}

/** The shape of the stored page state, as far as this file needs it. */
interface StatusState {
  rows?: unknown[];
  open?: { id?: string } | null;
  [key: string]: unknown;
}

/** The fixed origins the checks aim at, so a test can stub the network. */
export interface StatusDeps {
  fetch?: typeof fetch;
  dispatch?: typeof dispatch;
  /** Overridable so a test does not wait the confirmation out. */
  gapMs?: number;
  confirmGapMs?: number;
  log?: (line: string) => void;
}

const minute = (at: number = Date.now()) => new Date(at).toISOString().slice(0, 16) + 'Z';

function reason(error: unknown): string {
  const message = String((error as { message?: string })?.message || error);
  return message.slice(0, BODY_KEEP);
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
): Promise<StatusState | null> {
  try {
    const stored = await env.STATUS_KV.get(STATUS_KEY, 'json');
    if (stored && Array.isArray((stored as { rows?: unknown[] }).rows)) {
      return stored as StatusState;
    }
  } catch (error) {
    console.error('[status] the stored state could not be read', error);
  }
  try {
    const response = await call(`${SITE_ORIGIN}/status-page.json`, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const data = (await response.json()) as { rows?: unknown[] };
      if (data && Array.isArray(data.rows) && data.rows.length) {
        return data as StatusState;
      }
    }
  } catch (error) {
    console.error('[status] the site copy could not be read', error, minute(nowMs));
  }
  return null;
}

/**
 * One round of checks, folded into the stored state. A failure is looked at
 * twice; the second look decides. A failure is written down and not retried
 * beyond that: the next tick is the retry.
 */
export async function refreshStatus(
  env: StatusEnv,
  nowMs: number = Date.now(),
  deps: StatusDeps = {}
): Promise<{ checks: number; failed: number; pending: number; open: string | null }> {
  const call = deps.fetch ?? fetch;
  const route = deps.dispatch ?? dispatch;
  // A Worker cannot fetch its own workers.dev hostname: Cloudflare refuses the
  // same-zone loopback (error 1042). Serve the Worker's own public menu files
  // from the same handler in-process instead, the same way route checks call
  // dispatch without a network hop. Tests that pass a fetch stub keep it.
  const checkFetch: typeof fetch = deps.fetch
    ? call
    : async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === WORKER_ORIGIN && request.method === 'GET') {
          const file = await handleMenuFile(request, env as StatusEnv);
          if (file) return file;
        }
        return call(request);
      };
  const log = deps.log ?? ((line: string) => console.log('[status]', line));
  log(`starting at ${minute(nowMs)}`);

  // One read of the day's counter for the whole round: the checks are the
  // Worker's own monitoring, and each would otherwise read the same key again.
  // The rows they read are charged by `spend` as usual.
  const budget = await readBudget(env as BudgetEnv, nowMs);

  const { checks } = await runChecks({
    log,
    fetch: checkFetch,
    route: (request: Request) => route(request, env as Env, { budget }),
    now: nowMs,
    timeoutMs: 8000,
    userAgent: USER_AGENT,
    gapMs: deps.gapMs,
    confirmGapMs: deps.confirmGapMs === undefined ? CONFIRM_MS : deps.confirmGapMs
  });

  const base = await readBase(env, call, nowMs);
  const sorted = sortChecks(checks as Check[]);
  const at = sorted.length ? sorted[sorted.length - 1].at : minute(nowMs);
  const state = advanceStatus(base, { at, checks: sorted }, new Date(nowMs)) as unknown as StatusState;
  const written = JSON.stringify(state);
  await env.STATUS_KV.put(STATUS_KEY, written);
  // The tick just wrote the answer, so `GET /status.json` serves it from memory
  // at once: a page view right after a tick costs no KV read either.
  served = { body: written, at: nowMs };

  const open = (state as { open?: { id?: string } | null }).open;
  return {
    checks: checks.length,
    failed: (checks as Check[]).filter(checkFailed).length,
    pending: (checks as Check[]).filter((check) => checkFailed(check) && check.confirmed === false).length,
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

  const now = Date.now();
  if (served && now - served.at < STATUS_MEMO_MS) {
    return new Response(served.body, {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...corsHeaders(), ...NO_STORE }
    });
  }

  try {
    const stored = await env.STATUS_KV.get(STATUS_KEY, 'json');
    if (!stored) {
      // A missing key is not remembered, so the page answers the moment the
      // first tick writes one.
      return json({ error: 'No status check has run yet.' }, 404, NO_STORE);
    }
    const body = JSON.stringify(stored);
    served = { body, at: now };
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...corsHeaders(), ...NO_STORE }
    });
  } catch (error) {
    console.error('[status] the status file could not be read', error);
    return json({ error: 'The status file could not be read.' }, 503, NO_STORE);
  }
}

/** How old the newest check is, for a log line that says a tick is late. */
export function isStale(lastCheckAt: string | null, nowMs: number = Date.now()): boolean {
  const last = Date.parse(String(lastCheckAt));
  return !Number.isFinite(last) || nowMs - last > STALE_MS;
}
