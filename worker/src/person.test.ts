import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { ensurePersonSchema, readPersonId, resetPersonSchemaCache } from './person';

let mf: Miniflare;
let db: D1Database;

/** The shape the live database had before every table carried one id. */
const OLD_SCHEMA = [
  `CREATE TABLE votes (
     day TEXT NOT NULL,
     device TEXT NOT NULL,
     side TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     changes INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, device)
   )`,
  `CREATE INDEX votes_by_day ON votes (day)`,
  `CREATE TABLE side_scores (
     day TEXT NOT NULL,
     device TEXT NOT NULL,
     side TEXT NOT NULL,
     score INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     changes INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, device)
   )`,
  `CREATE TABLE dish_ratings (
     dish_id TEXT NOT NULL,
     rater_id TEXT NOT NULL,
     rating INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (dish_id, rater_id)
   )`,
  `CREATE INDEX dish_ratings_by_dish ON dish_ratings (dish_id)`,
  `CREATE TABLE rater_writes (
     rater_id TEXT NOT NULL,
     day TEXT NOT NULL,
     count INTEGER NOT NULL,
     PRIMARY KEY (rater_id, day)
   )`
];

async function columns(table: string): Promise<string[]> {
  const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return (rows.results ?? []).map((row) => String(row.name));
}

function req(headers: Record<string, string>): Request {
  return new Request('https://example.org/', { headers });
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['RATINGS_DB']
  });
  db = await mf.getD1Database('RATINGS_DB');
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  resetPersonSchemaCache();
  for (const table of ['votes', 'side_scores', 'dish_ratings', 'rater_writes']) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
});

describe('the person header', () => {
  test('is read under the new name', () => {
    expect(readPersonId(req({ 'X-Person-ID': 'p-1' }))).toBe('p-1');
  });

  test('is read under either old name, so a browser stays one person', () => {
    expect(readPersonId(req({ 'X-Device-ID': 'old-vote' }))).toBe('old-vote');
    expect(readPersonId(req({ 'X-Rater-ID': 'old-rater' }))).toBe('old-rater');
  });

  test('prefers the new header when both are present', () => {
    expect(readPersonId(req({ 'X-Person-ID': 'new', 'X-Device-ID': 'old' }))).toBe('new');
  });

  test('rejects a missing, long or odd value', () => {
    expect(readPersonId(req({}))).toBeNull();
    expect(readPersonId(req({ 'X-Person-ID': 'x'.repeat(65) }))).toBeNull();
    expect(readPersonId(req({ 'X-Person-ID': 'no spaces allowed' }))).toBeNull();
    expect(readPersonId(req({ 'X-Person-ID': '' }))).toBeNull();
  });
});

describe('the CORS answer', () => {
  test('allows the person header the page sends', async () => {
    const { corsHeaders } = await import('./http');
    const allowed = corsHeaders()['Access-Control-Allow-Headers'];
    expect(allowed).toContain('X-Person-ID');
    // The old pages still send theirs, and a browser with one open must work.
    expect(allowed).toContain('X-Device-ID');
    expect(allowed).toContain('X-Rater-ID');
  });
});

describe('the rename to one column', () => {
  test('moves the old id into person and keeps every row', async () => {
    for (const sql of OLD_SCHEMA) await db.prepare(sql).run();
    await db.batch([
      db.prepare('INSERT INTO votes (day, device, side, created_at, updated_at, changes) VALUES (?,?,?,?,?,?)')
        .bind('2026-12-09', 'browser-1', 'classicKitchen', 1, 2, 3),
      db.prepare('INSERT INTO side_scores (day, device, side, score, created_at, updated_at, changes) VALUES (?,?,?,?,?,?,?)')
        .bind('2026-12-09', 'browser-1', 'classicKitchen', 4, 1, 2, 0),
      db.prepare('INSERT INTO dish_ratings (dish_id, rater_id, rating, updated_at) VALUES (?,?,?,?)')
        .bind('broccoli', 'browser-1', 5, 9),
      db.prepare('INSERT INTO rater_writes (rater_id, day, count) VALUES (?,?,?)')
        .bind('browser-1', '2026-12-09', 1)
    ]);

    await ensurePersonSchema(db);

    expect(await columns('votes')).toContain('person');
    expect(await columns('votes')).not.toContain('device');
    expect(await columns('side_scores')).not.toContain('device');
    expect(await columns('dish_ratings')).not.toContain('rater_id');
    expect(await columns('rater_writes')).not.toContain('rater_id');

    const vote = await db.prepare('SELECT day, person, side, changes FROM votes').first<any>();
    expect(vote).toEqual({ day: '2026-12-09', person: 'browser-1', side: 'classicKitchen', changes: 3 });

    const score = await db.prepare('SELECT person, score FROM side_scores').first<any>();
    expect(score).toEqual({ person: 'browser-1', score: 4 });

    const rating = await db.prepare('SELECT person, rating FROM dish_ratings').first<any>();
    expect(rating).toEqual({ person: 'browser-1', rating: 5 });

    const writes = await db.prepare('SELECT person, count FROM rater_writes').first<any>();
    expect(writes).toEqual({ person: 'browser-1', count: 1 });

    // The indexes survive the swap.
    const index = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'votes_by_day'")
      .first<{ name: string }>();
    expect(index?.name).toBe('votes_by_day');
  });

  test('is a no-op on a database that already has person', async () => {
    await db.prepare('CREATE TABLE votes (day TEXT NOT NULL, person TEXT NOT NULL, PRIMARY KEY (day, person))').run();
    await db.prepare("INSERT INTO votes (day, person) VALUES ('2026-12-09', 'kept')").run();

    await ensurePersonSchema(db);

    const row = await db.prepare('SELECT person FROM votes').first<{ person: string }>();
    expect(row?.person).toBe('kept');
  });
});
