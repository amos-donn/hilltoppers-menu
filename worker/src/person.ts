/**
 * One person id, shared by every table.
 *
 * A random string the browser makes once and keeps. The vote, the side score and
 * every dish rating carry it, so a person's answers can be joined across the two
 * pages (they share an origin and therefore the same storage).
 *
 * It is not an account: no name, no email, no fingerprint, nothing derived from
 * the device. It is a random token and it is the only thing the Worker keeps.
 *
 * The old ids are still accepted, because a browser that already voted or
 * already rated must not become two people. A request may send any of three
 * headers; `X-Person-ID` wins, and the two old names are read when it is absent.
 * The page reuses whichever old id it finds and writes it under the new key.
 */

export const PERSON_HEADER = 'X-Person-ID';

/** Read-only fallbacks: the poll used one, the ratings page the other. */
export const LEGACY_HEADERS = ['X-Device-ID', 'X-Rater-ID'] as const;

export const MAX_PERSON_LENGTH = 64;

const PERSON_PATTERN = /^[A-Za-z0-9._:-]+$/;

/** The caller's person id, or null if it sent nothing usable. */
export function readPersonId(request: Request): string | null {
  for (const name of [PERSON_HEADER, ...LEGACY_HEADERS]) {
    const raw = request.headers.get(name);
    if (!raw) continue;
    const id = raw.trim();
    if (id && id.length <= MAX_PERSON_LENGTH && PERSON_PATTERN.test(id)) return id;
  }
  return null;
}

/**
 * The tables that hold a person, and the column each one used before.
 *
 * The id column is `person` in all of them now. A table that still has the old
 * column is rebuilt once, with its rows copied across: the old value was already
 * that browser's random id, so the copy invents no link, it only renames.
 */
interface Migration {
  table: string;
  legacy: string;
  create: string;
  copy: string;
  after?: string[];
}

const MIGRATIONS: Migration[] = [
  {
    table: 'votes',
    legacy: 'device',
    create: `CREATE TABLE votes_person (
       day TEXT NOT NULL,
       person TEXT NOT NULL,
       side TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       changes INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (day, person)
     )`,
    copy: `INSERT INTO votes_person (day, person, side, created_at, updated_at, changes)
           SELECT day, device, side, created_at, updated_at, changes FROM votes`,
    after: ['CREATE INDEX IF NOT EXISTS votes_by_day ON votes (day)']
  },
  {
    table: 'side_scores',
    legacy: 'device',
    create: `CREATE TABLE side_scores_person (
       day TEXT NOT NULL,
       person TEXT NOT NULL,
       side TEXT NOT NULL,
       score INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       changes INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (day, person)
     )`,
    copy: `INSERT INTO side_scores_person (day, person, side, score, created_at, updated_at, changes)
           SELECT day, device, side, score, created_at, updated_at, changes FROM side_scores`,
    after: ['CREATE INDEX IF NOT EXISTS side_scores_by_day ON side_scores (day)']
  },
  {
    table: 'dish_ratings',
    legacy: 'rater_id',
    create: `CREATE TABLE dish_ratings_person (
       dish_id TEXT NOT NULL,
       person TEXT NOT NULL,
       rating INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (dish_id, person)
     )`,
    copy: `INSERT INTO dish_ratings_person (dish_id, person, rating, updated_at)
           SELECT dish_id, rater_id, rating, updated_at FROM dish_ratings`
  },
  {
    table: 'rater_writes',
    legacy: 'rater_id',
    create: `CREATE TABLE rater_writes_person (
       person TEXT NOT NULL,
       day TEXT NOT NULL,
       count INTEGER NOT NULL,
       PRIMARY KEY (person, day)
     )`,
    copy: `INSERT INTO rater_writes_person (person, day, count)
           SELECT rater_id, day, count FROM rater_writes`
  }
];

async function columnsOf(db: D1Database, table: string): Promise<string[] | null> {
  try {
    const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const names = (rows.results ?? []).map((row) => String(row.name));
    return names.length ? names : null;
  } catch {
    // A table that does not exist yet: its own ensure step will create it.
    return null;
  }
}

let ready: Promise<void> | null = null;

/**
 * Makes sure every table carries `person`. Cheap after the first call in an
 * isolate: the work is four PRAGMA reads, and the rebuild happens at most once.
 */
export function ensurePersonSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = migrate(db).catch((error: unknown) => {
      // A failed migration must be retried on the next request, not cached.
      ready = null;
      throw error;
    });
  }
  return ready;
}

/** Tests only: forget the check this isolate already made. */
export function resetPersonSchemaCache(): void {
  ready = null;
}

async function migrate(db: D1Database): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const migration of MIGRATIONS) {
    const columns = await columnsOf(db, migration.table);
    if (!columns) continue;
    if (columns.includes('person') || !columns.includes(migration.legacy)) continue;

    // One transaction: create, copy, swap, re-index. Either all of it lands or
    // the old table is untouched.
    statements.push(
      db.prepare(`DROP TABLE IF EXISTS ${migration.table}_person`),
      db.prepare(migration.create),
      db.prepare(migration.copy),
      db.prepare(`DROP TABLE ${migration.table}`),
      db.prepare(`ALTER TABLE ${migration.table}_person RENAME TO ${migration.table}`),
      ...(migration.after ?? []).map((sql) => db.prepare(sql))
    );
  }
  if (statements.length) await db.batch(statements);
}
