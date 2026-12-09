/**
 * The lunch poll: which line did you get today.
 *
 * One row per device per day, so changing your vote replaces it and never
 * counts twice. A device is a random string the page makes and keeps; there is
 * no login, no email and nothing personal.
 *
 * The window is the school's day, not the caller's: it opens when the day's
 * menu is in D1 (the same signal the widget uses) and closes at the end of that
 * day in America/New_York. The server decides the day, so a caller cannot vote
 * for a day that is closed, or for a day whose menu is not up.
 */

import { json, preflight } from './http';
import { ensureMenuSchema, type MenuEnv } from './menu';

export interface VotesEnv extends MenuEnv {}

const TIME_ZONE = 'America/New_York';
const SIDES = ['classicKitchen', 'globalFare'] as const;
type Side = (typeof SIDES)[number];

const MAX_DEVICE_LENGTH = 64;
const MAX_BODY_BYTES = 512;
/** A device may change its mind, but not hammer the database. */
const MAX_CHANGES_PER_DAY = 20;
const MAX_HISTORY_DAYS = 400;
/**
 * The prediction needs a run of days before it can say anything. Until then the
 * page shows the live split and says so; it never shows a pick.
 */
const PREDICTION_DAYS = 14;
const PREDICTION_MIN_VOTES = 3;

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS votes (
     day TEXT NOT NULL,
     device TEXT NOT NULL,
     side TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     changes INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, device)
   )`,
  `CREATE INDEX IF NOT EXISTS votes_by_day ON votes (day)`
];

let schemaReady = false;

/** `wrangler deploy` does not run schema.sql, so the table is made on first use. */
export async function ensureVotesSchema(env: VotesEnv): Promise<void> {
  if (schemaReady) return;
  await ensureMenuSchema(env);
  for (const sql of SCHEMA_SQL) await env.RATINGS_DB.prepare(sql).run();
  schemaReady = true;
}

/** Exposed so the tests can run the same statements against a fresh database. */
export function votesSchemaStatements(): string[] {
  return [...SCHEMA_SQL];
}

/**
 * The school's calendar day. The hall is in Vermont, so "today" is a New York
 * day: at 9pm Eastern the UTC date has already rolled over, and a vote cast
 * over dinner would land on tomorrow. `en-CA` formats as YYYY-MM-DD.
 */
export function schoolToday(now: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(now));
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isSide(value: unknown): value is Side {
  return typeof value === 'string' && (SIDES as readonly string[]).includes(value);
}

function readDevice(request: Request): string | null {
  const raw = request.headers.get('X-Device-ID');
  if (!raw) return null;
  const id = raw.trim();
  if (!id || id.length > MAX_DEVICE_LENGTH || !/^[A-Za-z0-9._:-]+$/.test(id)) return null;
  return id;
}

interface Split {
  total: number;
  split: Record<Side, number>;
  shares: Record<Side, number>;
}

async function daySplit(env: VotesEnv, day: string): Promise<Split> {
  const rows = await env.RATINGS_DB.prepare(
    'SELECT side, COUNT(*) AS n FROM votes WHERE day = ? GROUP BY side'
  )
    .bind(day)
    .all<{ side: string; n: number }>();

  const split: Record<Side, number> = { classicKitchen: 0, globalFare: 0 };
  for (const row of rows.results ?? []) {
    if (isSide(row.side)) split[row.side] = Number(row.n) || 0;
  }
  const total = split.classicKitchen + split.globalFare;
  return {
    total,
    split,
    shares: {
      classicKitchen: total ? Math.round((split.classicKitchen / total) * 1000) / 1000 : 0,
      globalFare: total ? Math.round((split.globalFare / total) * 1000) / 1000 : 0
    }
  };
}

async function menuIsUp(env: VotesEnv, day: string): Promise<boolean> {
  const row = await env.RATINGS_DB.prepare('SELECT date FROM menu_days WHERE date = ?')
    .bind(day)
    .first<{ date: string }>();
  return Boolean(row);
}

/**
 * How many days carry enough votes to train on. The page reads this to say
 * "the prediction is not ready yet" with a real count instead of a promise.
 */
async function voteDays(env: VotesEnv): Promise<number> {
  const row = await env.RATINGS_DB.prepare(
    'SELECT COUNT(*) AS n FROM (SELECT day FROM votes GROUP BY day HAVING COUNT(*) >= ?)'
  )
    .bind(PREDICTION_MIN_VOTES)
    .first<{ n: number }>();
  return Number(row?.n) || 0;
}

interface DayState {
  date: string;
  open: boolean;
  reason: 'menu-not-up' | 'closed' | 'not-open' | null;
  mine: Side | null;
  split: Split;
  prediction: { ready: boolean; days: number; daysNeeded: number };
  stats: DeviceStats | null;
}

/**
 * What this device has done, for the two or three words under the question.
 * Nothing here is a guess: a day only counts as called once it has closed and a
 * side took more votes than the other.
 */
export interface DeviceStats {
  daysVoted: number;
  streak: number;
  called: number;
  callable: number;
}

function previousDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

async function deviceStats(env: VotesEnv, device: string, today: string): Promise<DeviceStats> {
  const mine = await env.RATINGS_DB.prepare(
    'SELECT day, side FROM votes WHERE device = ? ORDER BY day DESC LIMIT 400'
  )
    .bind(device)
    .all<{ day: string; side: string }>();
  const rows = (mine.results ?? []).filter((row) => isDate(row.day) && isSide(row.side));
  const daysVoted = rows.length;

  const voted = new Set(rows.map((row) => row.day));
  let streak = 0;
  let cursor = voted.has(today) ? today : previousDay(today);
  while (voted.has(cursor)) {
    streak += 1;
    cursor = previousDay(cursor);
  }

  const closed = rows.filter((row) => row.day < today);
  if (!closed.length) return { daysVoted, streak, called: 0, callable: 0 };

  const totals = await env.RATINGS_DB.prepare(
    `SELECT day,
            SUM(CASE WHEN side = 'classicKitchen' THEN 1 ELSE 0 END) AS ck,
            SUM(CASE WHEN side = 'globalFare' THEN 1 ELSE 0 END) AS gf
       FROM votes WHERE day < ? GROUP BY day`
  )
    .bind(today)
    .all<{ day: string; ck: number; gf: number }>();

  const byDay = new Map(
    (totals.results ?? []).map((row) => [row.day, { ck: Number(row.ck) || 0, gf: Number(row.gf) || 0 }])
  );

  let called = 0;
  let callable = 0;
  for (const row of closed) {
    const day = byDay.get(row.day);
    if (!day) continue;
    // A tie is nobody's call.
    if (day.ck === day.gf) continue;
    callable += 1;
    if ((day.ck > day.gf ? 'classicKitchen' : 'globalFare') === row.side) called += 1;
  }

  return { daysVoted, streak, called, callable };
}

async function dayState(env: VotesEnv, date: string, device: string | null): Promise<DayState> {
  const today = schoolToday();
  const up = await menuIsUp(env, date);
  const split = await daySplit(env, date);
  const days = await voteDays(env);

  let mine: Side | null = null;
  if (device) {
    const row = await env.RATINGS_DB.prepare('SELECT side FROM votes WHERE day = ? AND device = ?')
      .bind(date, device)
      .first<{ side: string }>();
    if (row && isSide(row.side)) mine = row.side;
  }

  const open = date === today && up;
  const reason: DayState['reason'] = open
    ? null
    : date < today
      ? 'closed'
      : date > today
        ? 'not-open'
        : 'menu-not-up';

  return {
    date,
    open,
    reason,
    mine,
    split,
    prediction: { ready: days >= PREDICTION_DAYS, days, daysNeeded: PREDICTION_DAYS },
    stats: device ? await deviceStats(env, device, today) : null
  };
}

function statePayload(state: DayState): Record<string, unknown> {
  return {
    date: state.date,
    open: state.open,
    reason: state.reason,
    total: state.split.total,
    split: state.split.split,
    shares: state.split.shares,
    mine: state.mine,
    prediction: state.prediction,
    stats: state.stats
  };
}

/** GET /api/votes/day?date=YYYY-MM-DD — one day's split, and whether it is open. */
export async function getVotesDay(request: Request, env: VotesEnv): Promise<Response> {
  const url = new URL(request.url);
  await ensureVotesSchema(env);

  const raw = url.searchParams.get('date');
  if (raw && !isDate(raw)) return json({ error: 'Unknown date.' }, 400);

  const state = await dayState(env, raw ?? schoolToday(), readDevice(request));
  return json(statePayload(state), 200);
}

/** POST /api/votes — one vote for the school's current day. */
export async function postVote(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const device = readDevice(request);
  if (!device) return json({ error: 'Missing device id.' }, 400);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: 'Body is too large.' }, 413);

  let side: unknown;
  try {
    side = (JSON.parse(raw || '{}') as { side?: unknown }).side;
  } catch {
    return json({ error: 'Body must be JSON.' }, 400);
  }
  if (!isSide(side)) return json({ error: 'Pick one of the two sides.' }, 400);

  const day = schoolToday();
  if (!(await menuIsUp(env, day))) {
    return json(
      { error: 'The poll is not open yet.', reason: 'menu-not-up', ...statePayload(await dayState(env, day, device)) },
      409
    );
  }

  const now = Date.now();
  // One row per device per day. A change replaces the side and bumps the
  // counter; the WHERE stops a script from flipping the vote in a loop.
  const result = await env.RATINGS_DB.prepare(
    `INSERT INTO votes (day, device, side, created_at, updated_at, changes)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (day, device) DO UPDATE SET
       side = excluded.side,
       updated_at = excluded.updated_at,
       changes = votes.changes + 1
     WHERE votes.changes < ?`
  )
    .bind(day, device, side, now, now, MAX_CHANGES_PER_DAY)
    .run();

  if (Number(result.meta?.changes ?? 0) === 0) {
    return json(
      { error: 'Too many changes today.', ...statePayload(await dayState(env, day, device)) },
      429
    );
  }

  return json(statePayload(await dayState(env, day, device)), 200);
}

/**
 * DELETE /api/votes — take the caller's vote back. Same window as a vote, so a
 * closed day cannot be emptied after the fact. A device with no vote is not an
 * error: the page just gets the day back as it stands.
 */
export async function deleteVote(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const device = readDevice(request);
  if (!device) return json({ error: 'Missing device id.' }, 400);

  const day = schoolToday();
  if (!(await menuIsUp(env, day))) {
    return json(
      { error: 'The poll is closed.', reason: 'menu-not-up', ...statePayload(await dayState(env, day, device)) },
      409
    );
  }

  await env.RATINGS_DB.prepare('DELETE FROM votes WHERE day = ? AND device = ?')
    .bind(day, device)
    .run();

  return json(statePayload(await dayState(env, day, device)), 200);
}

/**
 * GET /api/votes/history — every day with its split, for the offline backtest.
 * Small and read-only: no device ids leave the server.
 */
export async function votesHistory(env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);
  const rows = await env.RATINGS_DB.prepare(
    `SELECT day, side, COUNT(*) AS n FROM votes GROUP BY day, side ORDER BY day LIMIT ?`
  )
    .bind(MAX_HISTORY_DAYS * 2)
    .all<{ day: string; side: string; n: number }>();

  const byDay = new Map<string, { total: number; split: Record<Side, number> }>();
  for (const row of rows.results ?? []) {
    if (!isSide(row.side)) continue;
    const entry = byDay.get(row.day) ?? { total: 0, split: { classicKitchen: 0, globalFare: 0 } };
    entry.split[row.side] += Number(row.n) || 0;
    entry.total += Number(row.n) || 0;
    byDay.set(row.day, entry);
  }

  const days = [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(-MAX_HISTORY_DAYS)
    .map(([day, entry]) => ({
      date: day,
      total: entry.total,
      split: entry.split,
      shares: {
        classicKitchen: entry.total ? Math.round((entry.split.classicKitchen / entry.total) * 1000) / 1000 : 0,
        globalFare: entry.total ? Math.round((entry.split.globalFare / entry.total) * 1000) / 1000 : 0
      }
    }));

  return json(
    {
      days,
      prediction: { ready: days.filter((d) => d.total >= PREDICTION_MIN_VOTES).length >= PREDICTION_DAYS, daysNeeded: PREDICTION_DAYS }
    },
    200
  );
}

export async function handleVotes(request: Request, env: VotesEnv): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  if (method === 'OPTIONS') return preflight();
  if (pathname === '/api/votes' && method === 'POST') return postVote(request, env);
  if (pathname === '/api/votes' && method === 'DELETE') return deleteVote(request, env);
  if (pathname === '/api/votes/day' && method === 'GET') return getVotesDay(request, env);
  if (pathname === '/api/votes/history' && method === 'GET') return votesHistory(env);
  return null;
}
