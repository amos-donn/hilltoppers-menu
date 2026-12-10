/**
 * The day's read budget: a counter in Workers KV, and what a read route does
 * once the counter passes its guard.
 *
 * The free plan allows five million rows read a day, and it does not warn: on
 * 9 December 2026 it ran out at about 12:05 UTC and every ratings route answered
 * 503 until midnight. This file makes that impossible in normal use. Every
 * route that reads the database adds what it read to a counter for the UTC day,
 * and when that counter passes 80% of the allowance the read routes answer from
 * the last good page data instead of calling the database. Writes and votes
 * keep working.
 *
 * Two rules follow from the outage:
 *
 *   - The counter lives in KV, never in the database. The moment the allowance
 *     is spent, a counter row in D1 would be the first thing to stop answering.
 *   - The last good data lives in KV for the same reason. It is written by the
 *     cron from the same payloads the pages normally read from D1, so a reader
 *     gets the same numbers, older, with a note that says so.
 *
 * Nothing here holds a secret and no binding is new: it uses `STATUS_KV`, the
 * namespace the status checks already write.
 */

import { json } from './http';

export interface BudgetEnv {
  /** The KV namespace the status checks use. The counter goes here. */
  STATUS_KV?: KVNamespace;
}

/** What the free plan allows: five million rows read per day. */
export const DAILY_LIMIT = 5_000_000;

/** The share of the allowance where the read routes stop calling the database. */
export const GUARD_FRACTION = 0.8;

/** The row count that trips the guard: four million. */
export const GUARD_ROWS = Math.round(DAILY_LIMIT * GUARD_FRACTION);

/** The counter, one key per UTC day, so the day rollover is the reset. */
export function budgetKey(day: string): string {
  return `reads:v1:${day}`;
}

/** The last good page data, one value for every route the pages read. */
export const EARLIER_KEY = 'ratings:v1:earlier';

export function utcDay(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * What each route reads, in rows, at the load in `docs/d1-reads.md`: 120 voters
 * a day, each loading the page twice, voting once and opening the leaderboard
 * once. The numbers are the audit's, not a guess made here, and the doc shows
 * the arithmetic behind each one.
 *
 * An unknown route counts as ten rows: the guard must over-count a route that
 * nobody audited, never under-count it.
 */
export const ROUTE_ROWS: Record<string, number> = {
  // SELECT 1: the monitor's cheap read, no table and no row.
  'GET /api/health': 0,
  'GET /api/stats': 1,
  'GET /api/dishes': 1,
  'GET /api/ratings': 13,
  'GET /api/ratings/daily': 1,
  'GET /api/ratings/history': 41,
  'GET /api/leaderboard': 1,
  'GET /api/votes/day': 107,
  // Served from the KV map of closed days: no row of its own.
  'GET /api/votes/history': 1,
  'GET /api/side-scores/day': 4,
  'GET /api/menu/day': 31,
  'GET /api/menu/days': 82,
  'GET /api/menu/stats': 473,
  'POST /api/ratings': 5,
  'DELETE /api/ratings': 5,
  'POST /api/dishes/catalog': 1,
  'POST /api/votes': 107,
  'DELETE /api/votes': 107,
  'POST /api/side-scores': 6,
  'DELETE /api/side-scores': 6
};

/** The rows one request is charged. */
export function rowsFor(method: string, pathname: string): number {
  return ROUTE_ROWS[`${method} ${pathname}`] ?? 10;
}

/**
 * Rows counted but not yet written to KV. A write per request would spend the
 * free plan's 1,000 KV writes a day on this one counter, so the total is
 * batched: it is flushed when it reaches BATCH_ROWS or when BATCH_MS have
 * passed since the last flush.
 *
 * The free plan allows only 1,000 KV writes a day, and on 10 December 2026 the
 * account was at 509 by 15:48 UTC — about half. A flush every five minutes was
 * one of the two things spending them, at about 288 writes a day. Half an hour
 * is 48 writes a day, and 50,000 rows is still well below a tick's worth of
 * traffic in that time, so a busy half hour flushes on the row count instead.
 *
 * What the lag can cost: the counter can be at most 50,000 rows behind the
 * truth, because the row count flushes it earlier. The guard trips at
 * 4,000,000 counted rows and D1's limit is 5,000,000, so the guard is at most
 * 4,050,000 rows in when it trips: 950,000 rows, nineteen batches, short of the
 * limit. The row counts are worst-case estimates per page load, so the real
 * figure is lower still.
 */
let pending = 0;
let lastFlush = 0;
export const BATCH_ROWS = 50_000;
export const BATCH_MS = 30 * 60 * 1000;

/**
 * The answer `readBudget` keeps for a minute.
 *
 * Every request used to read the counter, and the five-minute tick runs about
 * 149 checks through this path, so one tick cost about 149 reads of the same
 * key: roughly 43,000 a day before a visitor arrived. The free plan allows
 * 100,000 KV reads a day, and on 10 December 2026 the account was halfway
 * through that; the alert was about these reads.
 *
 * The counter moves in steps of at most 50,000 rows and the guard sits a
 * million rows below the limit, so a minute-old answer cannot let a read slip
 * past it. A burst of requests, and a whole tick, now share one read.
 */
const READ_MEMO_MS = 60 * 1000;
let memo: { day: string; rows: number; at: number } | null = null;

/** Tests only: forget the unsent total and the remembered count. */
export function resetBudgetCache(): void {
  pending = 0;
  lastFlush = 0;
  memo = null;
}

/** Adds rows to today's counter, and writes it at most every few minutes. */
export async function spend(
  env: BudgetEnv,
  rows: number,
  options: { flush?: boolean } = {}
): Promise<void> {
  if (!env.STATUS_KV || !(rows > 0)) return;
  pending += rows;
  const now = Date.now();
  if (!options.flush && pending < BATCH_ROWS && now - lastFlush < BATCH_MS) return;

  const add = pending;
  pending = 0;
  lastFlush = now;
  const day = utcDay(now);
  try {
    const current = Number(await env.STATUS_KV.get(budgetKey(day))) || 0;
    await env.STATUS_KV.put(budgetKey(day), String(current + add), {
      // The key is per day and is read only that day; three days is enough to
      // read yesterday's total while it still matters.
      expirationTtl: 3 * 24 * 60 * 60
    });
    // The memo follows the write, so the count it serves never goes backwards:
    // the rows just spent are in it, and the guard trips on them.
    memo = { day, rows: current + add, at: now };
  } catch {
    // A failed write must not fail a request. The rows go back in the queue,
    // and the memo is dropped so the next read sees what KV really holds.
    pending += add;
    memo = null;
  }
}

export interface Budget {
  day: string;
  rows: number;
  tripped: boolean;
}

/**
 * Today's count. A KV that cannot answer reads as zero, so it never blocks.
 *
 * One read serves every request for the next minute: the rows counted in this
 * isolate but not yet written are added to it, so the answer is never behind
 * what this isolate has charged.
 */
export async function readBudget(env: BudgetEnv, now: number = Date.now()): Promise<Budget> {
  const day = utcDay(now);

  if (memo && memo.day === day && now - memo.at < READ_MEMO_MS) {
    const rows = memo.rows + pending;
    return { day, rows, tripped: rows >= GUARD_ROWS };
  }

  let rows = 0;
  try {
    const raw = await env.STATUS_KV?.get(budgetKey(day));
    rows = Number(raw) || 0;
  } catch {
    rows = 0;
  }
  memo = { day, rows, at: now };
  const total = rows + pending;
  return { day, rows: total, tripped: total >= GUARD_ROWS };
}

/**
 * Starts the day's count at zero, and forgets the day before yesterday.
 *
 * The key is per UTC day, so midnight starts a new count by itself; this makes
 * it explicit and gives the cron something to check. It writes only when the
 * key is missing, so a tick every five minutes costs one write a day, not 288.
 */
export async function resetBudget(
  env: BudgetEnv,
  now: number = Date.now()
): Promise<{ day: string; started: boolean } | null> {
  if (!env.STATUS_KV) return null;
  const day = utcDay(now);
  const existing = await env.STATUS_KV.get(budgetKey(day));
  if (existing === null) {
    await env.STATUS_KV.put(budgetKey(day), '0', { expirationTtl: 3 * 24 * 60 * 60 });
    return { day, started: true };
  }
  return { day, started: false };
}

// --- the last good page data ---------------------------------------------

/** One day's vote numbers: the split, the means, and every closed day's result. */
export interface EarlierVotes {
  date: string;
  open: boolean;
  total: number;
  split: Record<string, number>;
  shares: Record<string, number>;
  means: Record<string, { n: number; mean: number | null }>;
  /** Days in the last 90 that carry enough votes to train on. */
  days: number;
  /** School day -> the two counts, for the person's called/callable line. */
  outcomes: Record<string, { ck: number; gf: number }>;
}

/**
 * The page data the guard serves. A "bundle" key is the offset the caller is
 * in, because a page's day boundary moves with it: `{"240": …, "300": …}` are
 * Vermont in summer and in winter.
 */
export interface EarlierBundle {
  computedAt: number;
  stats?: Record<string, Record<string, unknown>>;
  dishesToday?: Record<string, Record<string, Record<string, unknown>>>;
  dishesAll?: Record<string, Record<string, unknown>>;
  agg?: Record<string, Record<string, unknown>>;
  /** The all-time per-dish averages, for `scope=all` on `/api/ratings`. */
  aggAll?: Record<string, unknown>;
  daily?: Record<string, Record<string, Record<string, unknown>>>;
  leaderboard?: Record<string, Record<string, unknown>>;
  votes?: EarlierVotes;
}

/** Reads the bundle, or null when the cron has not written one yet. */
export async function readEarlier(env: BudgetEnv): Promise<EarlierBundle | null> {
  if (!env.STATUS_KV) return null;
  try {
    const raw = await env.STATUS_KV.get(EARLIER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as EarlierBundle;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Merges the given parts into the stored bundle and writes it back, but only
 * when the value really changed: a stable bundle must not spend a KV write on
 * every tick.
 */
export async function writeEarlier(
  env: BudgetEnv,
  parts: Partial<Omit<EarlierBundle, 'computedAt'>>,
  computedAt: number = Date.now()
): Promise<boolean> {
  if (!env.STATUS_KV) return false;
  const previous = await readEarlier(env);
  const next: EarlierBundle = { ...(previous ?? {}), ...parts, computedAt };
  const before = JSON.stringify({ ...(previous ?? {}), computedAt: undefined });
  const after = JSON.stringify({ ...next, computedAt: undefined });
  if (before === after) return false;
  try {
    await env.STATUS_KV.put(EARLIER_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/** The offset a bundle should be taken from: the caller's, else Vermont's. */
function offsetKey(url: URL, bundle: EarlierBundle): string {
  const raw = Number(url.searchParams.get('offset'));
  const offset = Number.isFinite(raw) ? Math.max(-840, Math.min(840, raw)) : 240;
  const keys = Object.keys(bundle.stats ?? {});
  if (keys.includes(String(offset))) return String(offset);
  return keys.includes('240') ? '240' : keys[0] ?? '240';
}

/** The note every guarded answer carries, so a page can say what it is showing. */
function note(bundle: EarlierBundle, budget: Budget): Record<string, unknown> {
  const computedAt = Number(bundle.computedAt) || 0;
  const ageSeconds = computedAt ? Math.max(0, Math.round((Date.now() - computedAt) / 1000)) : null;
  return {
    showingEarlier: true,
    earlierAsOf: computedAt ? new Date(computedAt).toISOString() : null,
    earlierAgeSeconds: ageSeconds,
    // Why the pages are older than a minute: the day's read allowance is
    // nearly spent, and a page from an hour ago beats an error page.
    earlierReason: `The free plan allows ${DAILY_LIMIT.toLocaleString('en-US')} rows read a day, and ${budget.rows.toLocaleString('en-US')} are used.`
  };
}

/**
 * The guarded answer for a read route, or null when the route is not one the
 * bundle can answer (a menu route, or a path nobody audited): those keep their
 * normal path, because a page must never be handed data for another route.
 */
export function earlierAnswer(
  request: Request,
  bundle: EarlierBundle,
  budget: Budget
): Response | null {
  const url = new URL(request.url);
  const path = url.pathname;
  const offset = offsetKey(url, bundle);
  const base = { ...note(bundle, budget), asOf: new Date(bundle.computedAt || 0).toISOString() };

  if (path === '/api/stats' && bundle.stats?.[offset]) {
    return json({ ...bundle.stats[offset], ...base }, 200);
  }

  if (path === '/api/dishes') {
    const section = url.searchParams.get('period') ?? 'all';
    const scope = url.searchParams.get('scope');
    const from = scope === 'all' ? bundle.dishesAll?.[section] : bundle.dishesToday?.[offset]?.[section];
    if (from) return json({ ...from, ...base }, 200);
    return null;
  }

  if (path === '/api/ratings') {
    // A dish's own record, or one day of it when the caller names the day: the
    // widget reads the first, the dashboard the second.
    const wanted = (url.searchParams.get('scope') === 'all'
      ? bundle.aggAll?.ratings
      : bundle.agg?.[offset]?.ratings) as Record<string, { count: number; average: number }> | undefined;
    const counts = wanted ?? {};
    const raw = url.searchParams.get('dishes') ?? '';
    const ratings: Record<string, { count: number; average: number; myRating: number | null }> = {};
    for (const name of raw.split(',')) {
      const id = name.trim().toLowerCase().replace(/\s+/g, ' ');
      const entry = counts[id];
      if (entry) ratings[id] = { count: entry.count, average: entry.average, myRating: null };
    }
    return json({ ratings, ...base }, 200);
  }

  if (path === '/api/ratings/daily') {
    const period = url.searchParams.get('period');
    const category = url.searchParams.get('category');
    const section = period ? `period:${period}` : category ? `station:${category}` : 'all';
    const from = bundle.daily?.[offset]?.[section];
    if (from) return json({ ...from, ...base }, 200);
    return null;
  }

  if (path === '/api/leaderboard' && bundle.leaderboard?.[offset]) {
    return json({ ...bundle.leaderboard[offset], ...base }, 200);
  }

  if (path === '/api/votes/day' && bundle.votes) {
    const votes = bundle.votes;
    const raw = url.searchParams.get('date');
    const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : votes.date;
    // Only the stored day can be answered: another day's split is not in the
    // bundle, and inventing one would be worse than a null split.
    if (date !== votes.date) {
      return json(
        {
          date,
          open: false,
          reason: date < votes.date ? 'closed' : 'not-open',
          total: 0,
          split: { classicKitchen: 0, globalFare: 0 },
          shares: { classicKitchen: 0, globalFare: 0 },
          mine: null,
          prediction: { ready: votes.days >= 14, days: votes.days, daysNeeded: 14 },
          stats: null,
          sideScore: null,
          sideScores: votes.means,
          ...base
        },
        200
      );
    }
    return json(
      {
        date,
        // The poll stays open: a vote is a write, and writes keep working.
        open: votes.open,
        reason: votes.open ? null : 'closed',
        total: votes.total,
        split: votes.split,
        shares: votes.shares,
        mine: null,
        prediction: { ready: votes.days >= 14, days: votes.days, daysNeeded: 14 },
        stats: null,
        sideScore: null,
        sideScores: votes.means,
        ...base
      },
      200
    );
  }

  if (path === '/api/votes/history' && bundle.votes) {
    const days = Object.entries(bundle.votes.outcomes)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(-400)
      .map(([date, entry]) => {
        const total = entry.ck + entry.gf;
        return {
          date,
          total,
          split: { classicKitchen: entry.ck, globalFare: entry.gf },
          shares: {
            classicKitchen: total ? Math.round((entry.ck / total) * 1000) / 1000 : 0,
            globalFare: total ? Math.round((entry.gf / total) * 1000) / 1000 : 0
          }
        };
      });
    return json(
      {
        days,
        prediction: {
          ready: days.filter((day) => day.total >= 3).length >= 14,
          daysNeeded: 14
        },
        ...base
      },
      200
    );
  }

  if (path === '/api/side-scores/day' && bundle.votes) {
    const raw = url.searchParams.get('date');
    const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : bundle.votes.date;
    if (date !== bundle.votes.date) return null;
    return json(
      {
        date,
        scores: bundle.votes.means,
        total: Object.values(bundle.votes.means).reduce((sum, entry) => sum + (entry?.n ?? 0), 0),
        mine: null,
        ...base
      },
      200
    );
  }

  return null;
}
