/**
 * The lunch poll: which line did you get today.
 *
 * One row per person per day, so changing your vote replaces it and never
 * counts twice. A person is a random string the page makes and keeps; there is
 * no login, no email and nothing personal.
 *
 * The window is the school's day, not the caller's: it opens when the day's
 * menu is in D1 (the same signal the widget uses) and closes at the end of that
 * day in America/New_York. The server decides the day, so a caller cannot vote
 * for a day that is closed, or for a day whose menu is not up.
 */

import { json, preflight } from './http';
import { ensureMenuSchema, type MenuEnv } from './menu';
import { ensurePersonSchema, readPersonId } from './person';
import { markRatingsDirty } from './cache';
import { ensureRatingsSchema } from './shared';
import { readEarlier, type BudgetEnv } from './budget';

export interface VotesEnv extends MenuEnv, BudgetEnv {}

const TIME_ZONE = 'America/New_York';
const SIDES = ['classicKitchen', 'globalFare'] as const;
type Side = (typeof SIDES)[number];

const MAX_BODY_BYTES = 512;
/** A person may change its mind, but not hammer the database. */
const MAX_CHANGES_PER_DAY = 20;
const MAX_HISTORY_DAYS = 400;
/**
 * The prediction needs a run of days before it can say anything. Until then the
 * page shows the live split and says so; it never shows a pick.
 */
const PREDICTION_DAYS = 14;
const PREDICTION_MIN_VOTES = 3;
/** How far back the "is the prediction ready" count looks. */
const PREDICTION_WINDOW_DAYS = 90;

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS votes (
     day TEXT NOT NULL,
     person TEXT NOT NULL,
     side TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     changes INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, person)
   )`,
  `CREATE INDEX IF NOT EXISTS votes_by_day ON votes (day)`,
  // How good the side was, 1 to 5, given by the person who ate it. One row per
  // person per day, and only while the vote stands.
  `CREATE TABLE IF NOT EXISTS side_scores (
     day TEXT NOT NULL,
     person TEXT NOT NULL,
     side TEXT NOT NULL,
     score INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     changes INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, person)
   )`,
  `CREATE INDEX IF NOT EXISTS side_scores_by_day ON side_scores (day)`,
  // One row per person who has ever voted. The dashboard's people count used
  // to read every vote row, which is one row per person per day: the small
  // table is the same answer for a fraction of the reads.
  `CREATE TABLE IF NOT EXISTS voters (person TEXT PRIMARY KEY)`,
  `CREATE TRIGGER IF NOT EXISTS votes_voter
     AFTER INSERT ON votes
   BEGIN
     INSERT OR IGNORE INTO voters (person) VALUES (NEW.person);
   END`
];

let schemaReady = false;

/** `wrangler deploy` does not run schema.sql, so the table is made on first use. */
export async function ensureVotesSchema(env: VotesEnv): Promise<void> {
  if (schemaReady) return;
  await ensureMenuSchema(env);
  // A vote moves the dashboard's people count, and that is stamped in
  // `cache_state`, which is part of the ratings schema.
  await ensureRatingsSchema(env);
  for (const sql of SCHEMA_SQL) await env.RATINGS_DB.prepare(sql).run();
  // The vote rows written before this used `device`; their old value becomes
  // `person`, so a person who already voted stays one person.
  await ensurePersonSchema(env.RATINGS_DB);
  // The `voters` trigger only sees votes cast after it exists, so the votes
  // written before it are copied once. The count is one row, so a warm isolate
  // pays nothing and a first run pays one read of the votes table.
  const voters = await env.RATINGS_DB
    .prepare('SELECT COUNT(*) AS n FROM voters')
    .first<{ n: number }>();
  if (Number(voters?.n) === 0) {
    await env.RATINGS_DB.prepare('INSERT OR IGNORE INTO voters (person) SELECT person FROM votes').run();
  }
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
 *
 * Bounded on both ends: the last 90 days, and at most PREDICTION_DAYS rows,
 * because fourteen is the whole answer the reader needs. It used to group the
 * entire votes table on every poll page view.
 */
async function voteDays(env: VotesEnv): Promise<number> {
  // The cron keeps this count in KV, from the daily totals it already reads.
  // The query below stays as the fallback for a deploy without KV and for a
  // KV value that has not been written yet.
  const bundle = await readEarlier(env);
  if (bundle?.votes && typeof bundle.votes.days === 'number') return bundle.votes.days;

  const since = new Date(Date.now() - PREDICTION_WINDOW_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const row = await env.RATINGS_DB.prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT day FROM votes WHERE day >= ? GROUP BY day HAVING COUNT(*) >= ? LIMIT ?
     )`
  )
    .bind(since, PREDICTION_MIN_VOTES, PREDICTION_DAYS)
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
  stats: PersonStats | null;
  /** What this person said about the side it ate, or null. */
  sideScore: SideScore | null;
  /** The day's mean per side: the new label the model will learn from. */
  sideScores: SideMeans;
}

/** One person's answer to "how was the side today", 1 to 5. */
export interface SideScore {
  side: Side;
  score: number;
  at: number;
}

export interface SideMean {
  n: number;
  mean: number | null;
}

export type SideMeans = Record<Side, SideMean>;

function isScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

async function sideScoreFor(env: VotesEnv, day: string, person: string): Promise<SideScore | null> {
  const row = await env.RATINGS_DB.prepare(
    'SELECT side, score, updated_at FROM side_scores WHERE day = ? AND person = ?'
  )
    .bind(day, person)
    .first<{ side: string; score: number; updated_at: number }>();
  if (!row || !isSide(row.side) || !isScore(Number(row.score))) return null;
  return { side: row.side, score: Number(row.score), at: Number(row.updated_at) || 0 };
}

/** The day's mean score for each side, for the model and for the page. */
async function sideMeans(env: VotesEnv, day: string): Promise<SideMeans> {
  const rows = await env.RATINGS_DB.prepare(
    'SELECT side, COUNT(*) AS n, AVG(score) AS mean FROM side_scores WHERE day = ? GROUP BY side'
  )
    .bind(day)
    .all<{ side: string; n: number; mean: number | null }>();

  const out: SideMeans = { classicKitchen: { n: 0, mean: null }, globalFare: { n: 0, mean: null } };
  for (const row of rows.results ?? []) {
    if (!isSide(row.side)) continue;
    const n = Number(row.n) || 0;
    out[row.side] = { n, mean: n ? Math.round((Number(row.mean) || 0) * 1000) / 1000 : null };
  }
  return out;
}

/**
 * What this person has done, for the two or three words under the question.
 * Nothing here is a guess: a day only counts as called once it has closed and a
 * side took more votes than the other.
 */
export interface PersonStats {
  daysVoted: number;
  streak: number;
  called: number;
  callable: number;
}

function previousDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

async function personStats(env: VotesEnv, person: string, today: string): Promise<PersonStats> {
  const mine = await env.RATINGS_DB.prepare(
    'SELECT day, side FROM votes WHERE person = ? ORDER BY day DESC LIMIT 400'
  )
    .bind(person)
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

  const byDay = await closedDayTotals(env, today);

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

/**
 * Every closed day's two counts: what the "called" tally compares against.
 *
 * It used to be one query over every vote row ever cast, on every page view and
 * on every vote. The cron now keeps the same numbers in KV, one entry per day,
 * and only the two days that can still gain a vote are re-read; a closed day
 * cannot change, because a vote is only accepted for the school's today.
 */
async function closedDayTotals(
  env: VotesEnv,
  today: string
): Promise<Map<string, { ck: number; gf: number }>> {
  const bundle = await readEarlier(env);
  if (bundle?.votes?.outcomes) {
    return new Map(
      Object.entries(bundle.votes.outcomes)
        .filter(([day]) => day < today)
        .map(([day, entry]) => [day, { ck: Number(entry.ck) || 0, gf: Number(entry.gf) || 0 }])
    );
  }

  const totals = await env.RATINGS_DB.prepare(
    `SELECT day,
            SUM(CASE WHEN side = 'classicKitchen' THEN 1 ELSE 0 END) AS ck,
            SUM(CASE WHEN side = 'globalFare' THEN 1 ELSE 0 END) AS gf
       FROM votes WHERE day < ? GROUP BY day`
  )
    .bind(today)
    .all<{ day: string; ck: number; gf: number }>();

  return new Map(
    (totals.results ?? []).map((row) => [String(row.day), { ck: Number(row.ck) || 0, gf: Number(row.gf) || 0 }])
  );
}

async function dayState(env: VotesEnv, date: string, person: string | null): Promise<DayState> {
  const today = schoolToday();
  const up = await menuIsUp(env, date);
  const split = await daySplit(env, date);
  const days = await voteDays(env);

  let mine: Side | null = null;
  if (person) {
    const row = await env.RATINGS_DB.prepare('SELECT side FROM votes WHERE day = ? AND person = ?')
      .bind(date, person)
      .first<{ side: string }>();
    if (row && isSide(row.side)) mine = row.side;
  }

  const sideScore = person ? await sideScoreFor(env, date, person) : null;
  const sideScores = await sideMeans(env, date);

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
    stats: person ? await personStats(env, person, today) : null,
    sideScore,
    sideScores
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
    stats: state.stats,
    sideScore: state.sideScore,
    sideScores: state.sideScores
  };
}

/** GET /api/votes/day?date=YYYY-MM-DD — one day's split, and whether it is open. */
export async function getVotesDay(request: Request, env: VotesEnv): Promise<Response> {
  const url = new URL(request.url);
  await ensureVotesSchema(env);

  const raw = url.searchParams.get('date');
  if (raw && !isDate(raw)) return json({ error: 'Unknown date.' }, 400);

  const state = await dayState(env, raw ?? schoolToday(), readPersonId(request));
  return json(statePayload(state), 200);
}

/** POST /api/votes — one vote for the school's current day. */
export async function postVote(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const person = readPersonId(request);
  if (!person) return json({ error: 'Missing person id.' }, 400);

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
      { error: 'The poll is not open yet.', reason: 'menu-not-up', ...statePayload(await dayState(env, day, person)) },
      409
    );
  }

  const now = Date.now();
  // One row per person per day. A change replaces the side and bumps the
  // counter; the WHERE stops a script from flipping the vote in a loop.
  const result = await env.RATINGS_DB.prepare(
    `INSERT INTO votes (day, person, side, created_at, updated_at, changes)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (day, person) DO UPDATE SET
       side = excluded.side,
       updated_at = excluded.updated_at,
       changes = votes.changes + 1
     WHERE votes.changes < ?`
  )
    .bind(day, person, side, now, now, MAX_CHANGES_PER_DAY)
    .run();

  if (Number(result.meta?.changes ?? 0) === 0) {
    return json(
      { error: 'Too many changes today.', ...statePayload(await dayState(env, day, person)) },
      429
    );
  }

  // The score belongs to the side they ate. Switching sides drops it, so an
  // answer about one kitchen never lands on the other.
  await env.RATINGS_DB.prepare('DELETE FROM side_scores WHERE day = ? AND person = ? AND side <> ?')
    .bind(day, person, side)
    .run();

  // The dashboard's people count moves with a vote. One row, no rebuild: the
  // cron does that on its next tick.
  await markRatingsDirty(env).catch(() => undefined);

  return json(statePayload(await dayState(env, day, person)), 200);
}

/**
 * DELETE /api/votes — take the caller's vote back. Same window as a vote, so a
 * closed day cannot be emptied after the fact. A person with no vote is not an
 * error: the page just gets the day back as it stands.
 */
export async function deleteVote(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const person = readPersonId(request);
  if (!person) return json({ error: 'Missing person id.' }, 400);

  const day = schoolToday();
  if (!(await menuIsUp(env, day))) {
    return json(
      { error: 'The poll is closed.', reason: 'menu-not-up', ...statePayload(await dayState(env, day, person)) },
      409
    );
  }

  await env.RATINGS_DB.prepare('DELETE FROM votes WHERE day = ? AND person = ?')
    .bind(day, person)
    .run();
  // The score goes with the vote: it was about the meal the vote said they ate.
  await env.RATINGS_DB.prepare('DELETE FROM side_scores WHERE day = ? AND person = ?')
    .bind(day, person)
    .run();

  await markRatingsDirty(env).catch(() => undefined);

  return json(statePayload(await dayState(env, day, person)), 200);
}

/**
 * POST /api/side-scores — how good was the side today, 1 to 5.
 *
 * It sits on top of the vote: no vote, no score. A second call the same day
 * replaces the first, so a person can change their mind. The side comes from
 * the vote, not from the body, so a score can never name a kitchen the person
 * did not say they ate.
 */
export async function postSideScore(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const person = readPersonId(request);
  if (!person) return json({ error: 'Missing person id.' }, 400);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: 'Body is too large.' }, 413);

  let score: unknown;
  try {
    score = (JSON.parse(raw || '{}') as { score?: unknown }).score;
  } catch {
    return json({ error: 'Body must be JSON.' }, 400);
  }
  if (!isScore(score)) return json({ error: 'Give a whole number from 1 to 5.' }, 400);

  const day = schoolToday();
  if (!(await menuIsUp(env, day))) {
    return json(
      { error: 'The poll is not open yet.', reason: 'menu-not-up', ...statePayload(await dayState(env, day, person)) },
      409
    );
  }

  const vote = await env.RATINGS_DB.prepare('SELECT side FROM votes WHERE day = ? AND person = ?')
    .bind(day, person)
    .first<{ side: string }>();
  if (!vote || !isSide(vote.side)) {
    return json(
      { error: 'Pick a side first.', ...statePayload(await dayState(env, day, person)) },
      409
    );
  }

  const now = Date.now();
  const result = await env.RATINGS_DB.prepare(
    `INSERT INTO side_scores (day, person, side, score, created_at, updated_at, changes)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT (day, person) DO UPDATE SET
       side = excluded.side,
       score = excluded.score,
       updated_at = excluded.updated_at,
       changes = side_scores.changes + 1
     WHERE side_scores.changes < ?`
  )
    .bind(day, person, vote.side, Number(score), now, now, MAX_CHANGES_PER_DAY)
    .run();

  if (Number(result.meta?.changes ?? 0) === 0) {
    return json(
      { error: 'Too many changes today.', ...statePayload(await dayState(env, day, person)) },
      429
    );
  }

  return json(statePayload(await dayState(env, day, person)), 200);
}

/** DELETE /api/side-scores — take the score back. The vote stays. */
export async function deleteSideScore(request: Request, env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  const person = readPersonId(request);
  if (!person) return json({ error: 'Missing person id.' }, 400);

  const day = schoolToday();
  await env.RATINGS_DB.prepare('DELETE FROM side_scores WHERE day = ? AND person = ?')
    .bind(day, person)
    .run();

  return json(statePayload(await dayState(env, day, person)), 200);
}

/**
 * GET /api/side-scores/day?date=YYYY-MM-DD — the day's mean score per side,
 * and this person's own score. Names nothing, counts nothing personal.
 */
export async function getSideScoresDay(request: Request, env: VotesEnv): Promise<Response> {
  const url = new URL(request.url);
  await ensureVotesSchema(env);

  const raw = url.searchParams.get('date');
  if (raw && !isDate(raw)) return json({ error: 'Unknown date.' }, 400);

  const date = raw ?? schoolToday();
  const person = readPersonId(request);
  return json(
    {
      date,
      scores: await sideMeans(env, date),
      total: await env.RATINGS_DB.prepare('SELECT COUNT(*) AS n FROM side_scores WHERE day = ?')
        .bind(date)
        .first<{ n: number }>()
        .then((row) => Number(row?.n) || 0),
      mine: person ? await sideScoreFor(env, date, person) : null
    },
    200
  );
}

/**
 * GET /api/votes/history — every day with its split, for the offline backtest.
 * Small and read-only: no person ids leave the server.
 */
export async function votesHistory(env: VotesEnv): Promise<Response> {
  await ensureVotesSchema(env);

  // The cron's day-by-day totals answer this without reading the votes table.
  const bundle = await readEarlier(env);
  if (bundle?.votes?.outcomes) {
    const days = Object.entries(bundle.votes.outcomes)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(-MAX_HISTORY_DAYS)
      .map(([date, entry]) => {
        const total = (Number(entry.ck) || 0) + (Number(entry.gf) || 0);
        return {
          date,
          total,
          split: { classicKitchen: Number(entry.ck) || 0, globalFare: Number(entry.gf) || 0 },
          shares: {
            classicKitchen: total ? Math.round(((Number(entry.ck) || 0) / total) * 1000) / 1000 : 0,
            globalFare: total ? Math.round(((Number(entry.gf) || 0) / total) * 1000) / 1000 : 0
          }
        };
      });
    return json(
      {
        days,
        prediction: {
          ready: days.filter((day) => day.total >= PREDICTION_MIN_VOTES).length >= PREDICTION_DAYS,
          daysNeeded: PREDICTION_DAYS
        }
      },
      200
    );
  }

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
  if (pathname === '/api/side-scores' && method === 'POST') return postSideScore(request, env);
  if (pathname === '/api/side-scores' && method === 'DELETE') return deleteSideScore(request, env);
  if (pathname === '/api/side-scores/day' && method === 'GET') return getSideScoresDay(request, env);
  return null;
}
