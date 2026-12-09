-- Ratings backend for the Hilltoppers menu widget.
--
-- Apply with:
--   npx wrangler d1 execute hilltoppers-menu-ratings --config wrangler.toml --file=schema.sql --remote

-- The catalogue: one row per dish ever seen on the menu, keyed by the
-- normalised dish name so the same dish keeps its ratings across days.
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

-- Which days a dish was served, so the catalogue can say when it first
-- appeared and the menu widget can show a dish's history.
CREATE TABLE IF NOT EXISTS dish_days (
  dish_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (dish_id, day)
);

CREATE INDEX IF NOT EXISTS dish_days_by_day ON dish_days (day);

-- Which stations served a dish on which day. A dish can be on both stations,
-- and can move between them, so this is a many-to-many over days.
CREATE TABLE IF NOT EXISTS dish_stations (
  dish_id TEXT NOT NULL,
  station TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (dish_id, station, day)
);

CREATE INDEX IF NOT EXISTS dish_stations_by_day ON dish_stations (day);

-- Which meal periods a dish was listed in on which day. A dish can appear at
-- both lunch and dinner, so this is a many-to-many like dish_stations.
CREATE TABLE IF NOT EXISTS dish_periods (
  dish_id TEXT NOT NULL,
  period TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (dish_id, period, day)
);

CREATE INDEX IF NOT EXISTS dish_periods_by_day ON dish_periods (day);

-- One rating per dish per person. Re-rating replaces the previous value.
-- `person` is the same random id the vote and the side score carry (see
-- worker/src/person.ts), so one browser is one person across every table.
CREATE TABLE IF NOT EXISTS dish_ratings (
  dish_id TEXT NOT NULL,
  person TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (dish_id, person)
);

CREATE INDEX IF NOT EXISTS dish_ratings_by_dish ON dish_ratings (dish_id);

-- One person's own rows, so "my rating" is a lookup instead of a table scan.
CREATE INDEX IF NOT EXISTS dish_ratings_by_person ON dish_ratings (person);

-- A light daily write cap per person, so a script cannot stuff the ballot.
CREATE TABLE IF NOT EXISTS rater_writes (
  person TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (person, day)
);

-- The dish-strength fit (BETA), rebuilt at most every ten minutes and served
-- from here, so a dashboard view is one small read rather than a refit. The key
-- carries the caller's day and UTC offset, because the meal line depends on
-- which day it is where the reader is.
CREATE TABLE IF NOT EXISTS leaderboard_cache (
  key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  ratings INTEGER NOT NULL
);

-- The page numbers, one row per page-shaped answer: the statistics block, a
-- dish list, the per-dish averages, the per-day histogram and the per-station
-- timelines. The cron builds them, and a read route fetches one row. A page
-- view therefore costs a row rather than an aggregation over every rating.
-- Without this, two full scans of `dish_ratings` per page view reached the free
-- plan's daily read limit in one busy day.
CREATE TABLE IF NOT EXISTS snapshot_cache (
  key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  computed_at INTEGER NOT NULL
);

-- One row of bookkeeping behind the cache: when a write last made it stale,
-- when the cron last rebuilt it, when the strength fit was rebuilt, and whether
-- the catalogue (which the dish list is built from) needs re-reading.
CREATE TABLE IF NOT EXISTS cache_state (
  id TEXT PRIMARY KEY,
  dirty_at INTEGER NOT NULL,
  built_at INTEGER NOT NULL,
  board_at INTEGER NOT NULL,
  catalog_dirty INTEGER NOT NULL DEFAULT 0
);

-- The menu itself. One row per dish, keyed by the source's dish id (the GUID in
-- `data-recipe-identifier`), not by name: a rename updates the row instead of
-- creating a second record. Nutrition, labels and ingredients are JSON text.
CREATE TABLE IF NOT EXISTS menu_dishes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  station TEXT,
  meal TEXT,
  section TEXT,
  portion TEXT,
  nutrients TEXT NOT NULL DEFAULT '[]',
  labels TEXT NOT NULL DEFAULT '[]',
  ingredients TEXT NOT NULL DEFAULT '[]',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

-- One row per served day: the ordered dish ids per meal and station, so the day
-- can be rebuilt exactly and the widget's day arrows keep working.
CREATE TABLE IF NOT EXISTS menu_days (
  date TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- What the last scheduled sync did, so a run can be checked from outside. The
-- Worker's cron reads the public menu.json into D1 and is the only writer.
CREATE TABLE IF NOT EXISTS menu_sync (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  body TEXT NOT NULL
);

-- The lunch poll: one row per person per day. A changed vote replaces the row,
-- so a person never counts twice. `changes` caps how often one person may flip.
-- `person` is the same id as `dish_ratings.person`.
CREATE TABLE IF NOT EXISTS votes (
  day TEXT NOT NULL,
  person TEXT NOT NULL,
  side TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  changes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, person)
);

CREATE INDEX IF NOT EXISTS votes_by_day ON votes (day);

-- How good was the side the person ate, 1 to 5, given the same day they voted.
-- One row per person per day, and only after a vote: the row is deleted when
-- the vote is deleted or when the person switches to the other side. `side` is
-- the side they scored, `changes` caps how often one person may edit.
CREATE TABLE IF NOT EXISTS side_scores (
  day TEXT NOT NULL,
  person TEXT NOT NULL,
  side TEXT NOT NULL,
  score INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  changes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, person)
);

CREATE INDEX IF NOT EXISTS side_scores_by_day ON side_scores (day);

-- One row per person who has ever voted. The dashboard counts people, and
-- reading every vote row to do it is one row per person per day, so this table
-- is the same answer for a fraction of the reads. The trigger that fills it is
-- made by the Worker (ensureVotesSchema in src/votes.ts), because a schema file
-- split on one semicolon per statement cannot carry a trigger body.
CREATE TABLE IF NOT EXISTS voters (person TEXT PRIMARY KEY);
