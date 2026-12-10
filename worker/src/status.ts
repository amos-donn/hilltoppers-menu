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
  advanceStatus,
  checkFailed,
  runChecks,
  sortChecks,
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
  const log = deps.log ?? ((line: string) => console.log('[status]', line));
  log(`starting at ${minute(nowMs)}`);
  const { checks } = await runChecks({
    log,
    fetch: call,
    route: (request: Request) => route(request, env as Env),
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
  await env.STATUS_KV.put(STATUS_KEY, JSON.stringify(state));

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
  try {
    const stored = await env.STATUS_KV.get(STATUS_KEY, 'json');
    if (!stored) return json({ error: 'No status check has run yet.' }, 404, NO_STORE);
    return json(stored, 200, NO_STORE);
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
