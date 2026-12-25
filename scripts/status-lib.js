// Shared downtime logic. It runs in the browser (status.html and the banner
// script), in Node (scripts/check-status.mjs and the tests) and inside the
// ratings Worker (worker/src/status.ts), so it uses no imports and no Node API:
// one list of checks, one set of failure classes, one way to build the page.
//
// A check is one look at one thing:
//   { name, at, ok, status?, ms, body?, detail?, content?, reason?, pages?, confirmed? }
// `at` is the UTC minute. `ok` is the verdict the probe reached. `reason` is the
// class the probe proved from what it saw (a missing marker, a wrong shape, a
// version that disagrees). `pages` says which pages a failure is felt on.
// `confirmed` is false when a check failed once and has not failed twice yet.
//
// Nothing here invents a fact. A class is read from the recorded check. A day is
// green when no incident was recorded on it, and a percentage appears only when
// checks are behind it. An hour whose checks could not run says so instead of
// staying quietly green.

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** A check slower than this is slow. One slow answer is not enough to colour an hour. */
export const SLOW_MS = 5000;
/**
 * How many slow checks in one hour make the hour amber. One slow answer is a
 * cold start or a busy moment, not a fault: two in the same hour is a pattern.
 */
export const SLOW_REPEATS = 2;
/** A second sample this much slower than the first is an amber trend. */
export const TREND_RATIO = 1.5;
export const TREND_MIN_MS = 200;
/**
 * Older than this, the checks count as stopped. Nothing that shows health may
 * use a file older than this: the card and the banner say the checks stopped.
 */
export const STALE_MS = 45 * MIN_MS;
/** How long a first failure waits for its second look: one minute, not one hour. */
export const CONFIRM_MS = 60 * 1000;
/** The gap between the two samples that catch a rising time. */
export const TREND_GAP_MS = 3000;
/** How much history status-data.json keeps. */
export const HISTORY_DAYS = 40;
/** The first day of the menu archive. The grid starts here. */
export const ARCHIVE_START = '2026-09-25';
/** Written into both data files, so a reader can tell the shapes apart. */
export const SCHEMA = 3;
/** The version status.html and the banner script ask for. Bump with any change. */
export const ASSET_VERSION = 17;

export const SITE_ORIGIN = 'https://amos-donn.github.io/hilltoppers-menu';
export const WORKER_ORIGIN = 'https://hilltoppers-menu-ratings.amos-donn.workers.dev';

/** The three downtime windows, in the order the page draws them. */
export const WINDOW_LABELS = [
  'Downtime today (UTC)',
  'Downtime, last 7 days',
  'Downtime, last 30 days',
];

/** The pages the banner can appear on. */
export const PAGES = ['menu', 'polls', 'status', 'dashboard'];

// --- what the monitor looks at -------------------------------------------

/**
 * Everything the monitor looks at, every five minutes.
 *
 * Each entry is cheap and says what it proves: `kind` is how it is probed, and
 * a route carries `rows`, the rows D1 reads for it, so the run's read cost can
 * be added up (and a test can fail when it grows). `pages` is where a failure
 * is felt, when the probe cannot say better than the class default.
 */
export const CHECKS = [
  {
    name: 'site',
    kind: 'page',
    group: 'pages',
    label: 'menu page',
    origin: 'site',
    path: '/',
    page: 'menu',
    markers: ['<title>Hilltoppers Menu</title>', 'id="menuDisplay"', 'id="scopeAll"'],
    minBytes: 50000,
  },
  {
    name: 'polls-page',
    kind: 'page',
    group: 'pages',
    label: '/polls',
    origin: 'site',
    path: '/polls',
    page: 'polls',
    markers: ['Which did you get today?', 'id="lineups"'],
    minBytes: 40000,
  },
  {
    name: 'status-page',
    kind: 'page',
    group: 'pages',
    label: '/status',
    origin: 'site',
    path: '/status',
    page: 'status',
    markers: ['<h1>Status</h1>', 'id="status-body"'],
    minBytes: 5000,
  },
  {
    name: 'dashboard-page',
    kind: 'page',
    group: 'pages',
    label: '/dashboard.html',
    origin: 'site',
    path: '/dashboard.html',
    page: 'dashboard',
    markers: ['ratings dashboard has moved'],
    minBytes: 500,
  },
  {
    name: 'page-assets',
    kind: 'assets',
    group: 'assets',
    label: 'page scripts',
    origin: 'site',
    path: '/status',
    pages: PAGES,
  },
  {
    name: 'menu-fresh',
    names: ['menu-fresh', 'build-fresh'],
    kind: 'file',
    group: 'menu',
    label: 'menu-all.json',
    // The Worker's five-minute cron builds the menu now; its public file is
    // served from KV, not from the pages' GitHub Pages copy.
    origin: 'worker',
    path: '/menu-all.json',
  },
  {
    name: 'db-read',
    kind: 'route',
    group: 'ratings',
    label: 'GET /api/health',
    origin: 'worker',
    path: '/api/health',
    shape: 'health',
    rows: 0,
  },
  {
    name: 'stats',
    kind: 'route',
    group: 'ratings',
    label: 'GET /api/stats',
    origin: 'worker',
    path: '/api/stats',
    shape: 'stats',
    rows: 1,
  },
  {
    name: 'stats-again',
    kind: 'route',
    group: 'ratings',
    second: true,
    label: 'GET /api/stats (second sample)',
    origin: 'worker',
    path: '/api/stats',
    shape: 'stats',
    rows: 1,
  },
  {
    name: 'dishes',
    kind: 'route',
    group: 'ratings',
    label: 'GET /api/dishes?scope=all',
    origin: 'worker',
    path: '/api/dishes?scope=all',
    shape: 'dishes',
    rows: 1,
  },
  {
    name: 'ratings',
    kind: 'route',
    group: 'ratings',
    label: 'GET /api/ratings?scope=all',
    origin: 'worker',
    path: '/api/ratings?scope=all&dishes=cheese%20pizza,sandwich',
    shape: 'ratings',
    rows: 1,
  },
  {
    name: 'votes-day',
    kind: 'route',
    group: 'ratings',
    // Today's votes are read on the poll page. If only this fails, the menu is
    // still right, and the menu must not banner for it.
    pages: ['polls'],
    label: 'GET /api/votes/day',
    origin: 'worker',
    path: '/api/votes/day',
    dated: true,
    shape: 'votesDay',
    rows: 107,
  },
  {
    name: 'side-scores-day',
    kind: 'route',
    group: 'ratings',
    pages: ['polls'],
    label: 'GET /api/side-scores/day',
    origin: 'worker',
    path: '/api/side-scores/day',
    dated: true,
    shape: 'sideScores',
    rows: 4,
  },
  {
    name: 'menu-day',
    kind: 'route',
    group: 'ratings',
    pages: ['menu'],
    label: 'GET /api/menu/day',
    origin: 'worker',
    path: '/api/menu/day',
    dated: true,
    shape: 'menuDay',
    rows: 31,
  },
  {
    name: 'leaderboard',
    kind: 'route',
    group: 'ratings',
    label: 'GET /api/leaderboard',
    origin: 'worker',
    path: '/api/leaderboard',
    shape: 'leaderboard',
    rows: 1,
  },
  {
    name: 'leaderboard-again',
    kind: 'route',
    group: 'ratings',
    second: true,
    label: 'GET /api/leaderboard (second sample)',
    origin: 'worker',
    path: '/api/leaderboard',
    shape: 'leaderboard',
    rows: 1,
  },
  {
    name: 'ratings-present',
    kind: 'route',
    group: 'ratings',
    label: 'scores in /api/dishes',
    origin: 'worker',
    path: '/api/dishes?scope=all',
    shape: 'scored',
    rows: 1,
  },
];

/** The rows one five-minute run reads. A test fails when this grows. */
export const RUN_ROWS = CHECKS.filter((def) => def.kind === 'route').reduce(
  (sum, def) => sum + (Number(def.rows) || 0),
  0
);

/** Failing in the same part is one incident, not one each. */
export const GROUPS = {
  site: ['site'],
  pages: ['polls-page', 'status-page', 'dashboard-page'],
  assets: ['page-assets'],
  ratings: [
    'db-read',
    'stats',
    'stats-again',
    'dishes',
    'ratings',
    'votes-day',
    'side-scores-day',
    'menu-day',
    'leaderboard',
    'leaderboard-again',
    'ratings-present',
  ],
  menu: ['menu-fresh', 'build-fresh'],
};

// --- what a failure means -------------------------------------------------

/** The free reads reset at 00:00 UTC, and the writes do too. */
export function quotaEndsAt(startMs) {
  const start = new Date(startMs);
  if (!Number.isFinite(start.getTime())) return null;
  return Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1);
}

/** "7:00 pm local time" for a UTC instant, in the hall's own clock. */
export function localClock(ms) {
  if (!Number.isFinite(ms)) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: '2-digit',
    })
      .format(new Date(ms))
      .replace(/([AP])M$/i, (_, letter) => `${letter.toLowerCase()}m`);
  } catch {
    return '';
  }
}

const CLEARS = (startMs) => {
  const end = quotaEndsAt(startMs);
  if (!end) return 'It clears by itself at the next 00:00 UTC.';
  return `It clears by itself at ${localClock(end)} local time (00:00 UTC).`;
};

/**
 * One class per failure that really happens. Each carries the four plain lines
 * the page shows, in this order: what broke, what it means on the page you are
 * on, what still works, and what happens next. `stops` is the one thing that
 * stopped, for the banner; `pages` is where the banner belongs.
 */
export const CLASSES = {
  d1_read_limit: {
    title: 'The ratings database is over its free daily read limit',
    short: 'Ratings paused for today',
    part: 'Account',
    quota: true,
    pages: ['menu', 'polls', 'status', 'dashboard'],
    stops: 'Dish ratings and the lunch poll',
    works: 'The menu, with every dish and its nutrition',
    what: 'The ratings database has used all of the free reads it is allowed in one day.',
    means: 'Stars and the poll cannot answer until the free reads reset. The menu still loads from its saved file.',
    next: 'Nothing needs a click. Everything comes back by itself at the reset.',
  },
  d1_write_limit: {
    title: 'The ratings database is over its free daily write limit',
    short: 'Ratings cannot be saved today',
    part: 'Account',
    quota: true,
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Saving a rating, a vote or a side score',
    works: 'Showing the ratings and the poll results already saved',
    what: 'The database has taken all of the free writes it allows in one day.',
    means: 'A new rating or vote cannot be saved right now. What is already saved still shows.',
    next: 'Nothing needs a click. Saving works again at the reset.',
  },
  d1_unreachable: {
    title: 'The ratings database could not be reached',
    short: 'Ratings cannot reach the database',
    part: 'Ratings database',
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Dish ratings and the lunch poll',
    works: 'The menu, with every dish and its nutrition',
    what: 'The Worker that serves ratings could not open the ratings database.',
    means: 'Stars and the poll show they are unavailable. The menu does not wait for them.',
    next: 'It is tried again every five minutes. Nothing is changed by hand.',
  },
  d1_schema: {
    title: 'The ratings database is missing a table or a column',
    short: 'Ratings database is out of date',
    part: 'Ratings database',
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Dish ratings and the lunch poll',
    works: 'The menu, with every dish and its nutrition',
    what: 'A table or a column that the site expects is not in the database.',
    means: 'This is not a busy day or a quota. The routes cannot read or write until the database matches the code.',
    next: 'It stays broken until the database is updated, and the banner clears by itself as soon as the routes answer.',
  },
  d1_error: {
    title: 'The ratings database returned an error',
    short: 'Ratings database error',
    part: 'Ratings database',
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Dish ratings and the lunch poll',
    works: 'The menu, with every dish and its nutrition',
    what: 'The ratings database answered with an error the monitor does not recognise.',
    means: 'The page says ratings are not available right now, and borrows no number from anywhere.',
    next: 'Every five minutes the same checks run again, and the banner clears on the first answer that works.',
  },
  worker_down: {
    title: 'The ratings Worker did not answer',
    short: 'Ratings service is down',
    part: 'Worker',
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Dish ratings and the lunch poll',
    works: 'The menu, with every dish and its nutrition',
    what: 'The small service that answers ratings and the poll did not answer at all.',
    means: 'Stars are grey and the poll says it is unavailable. The menu is a saved file, so it still loads.',
    next: 'It is checked every five minutes. A Worker that stays down needs a new deploy; nothing is clicked here.',
  },
  bad_shape: {
    title: 'A ratings route answered with the wrong shape',
    short: 'A ratings answer was not what the page expects',
    part: 'Ratings',
    pages: ['dashboard'],
    stops: 'The part of the page that reads that answer',
    works: 'The rest of the page',
    what: 'A route answered 200, but the answer did not have the fields the page reads.',
    means: 'The page shows its own empty state instead of a wrong number.',
    next: 'It clears as soon as that route answers with the right fields.',
  },
  menu_stale: {
    title: "The saved menu is stale or missing",
    short: "Today's menu did not arrive",
    part: 'Menu file',
    pages: ['menu', 'polls'],
    stops: "Today's menu",
    works: 'Ratings and the lunch poll',
    what: 'The saved menu file does not hold today, or it could not be loaded.',
    means: 'The menu shows the newest day it has. It never pretends an old day is today.',
    next: 'The menu is scraped several times a day. It clears on the next good build.',
  },
  build_stale: {
    title: 'The nightly menu build has not run',
    short: 'The menu build is a day old',
    part: 'Menu build',
    pages: ['menu', 'polls'],
    stops: 'Nothing yet',
    works: 'Every page as it is now',
    what: 'The file the menu build writes is more than a day old.',
    means: "Today's menu can go stale if the build keeps failing. Nothing is wrong on the page yet.",
    next: 'The build runs on its own schedule. The banner clears when a newer file is written.',
  },
  page_script: {
    title: 'A page did not load a file it needs',
    short: 'A page is missing its script',
    part: 'Page files',
    pages: ['menu'],
    stops: 'That page drawing its content',
    works: 'The other pages',
    what: 'The page arrived, but a script or style it asks for did not.',
    means: 'The page can look empty even though the site is up, because the script that fills it did not load.',
    next: 'It clears when the missing file answers again.',
  },
  asset_mismatch: {
    title: 'A page and its script are different versions',
    short: 'A page and its script disagree on the version',
    part: 'Page files',
    pages: ['menu', 'polls', 'status', 'dashboard'],
    stops: 'That page, or the incident bar',
    works: 'The other pages',
    what: 'A page asks for one version of a file, and the file says it is another.',
    means: 'The two can disagree about the data they share, which is how the phone bar broke once.',
    next: 'It clears when the page and the file name the same version.',
  },
  site_down: {
    title: 'The site did not load',
    short: 'The site did not load',
    part: 'Site',
    pages: ['menu', 'polls', 'status', 'dashboard'],
    stops: 'Every page',
    works: 'Nothing on this site',
    what: 'GitHub Pages did not answer, so no page could be opened.',
    means: 'Nothing on the site can be read until it answers.',
    next: 'It is tried again every five minutes; the banner clears on the first page that loads.',
  },
  page_down: {
    title: 'A page did not load',
    short: 'A page did not load',
    part: 'Pages',
    pages: ['status'],
    stops: 'That page',
    works: 'The other pages',
    what: 'One page on the site did not answer while the rest did.',
    means: 'That page cannot be opened. The rest of the site is unaffected.',
    next: 'It is tried again every five minutes; the banner clears when the page answers.',
  },
  no_ratings: {
    title: 'No dish carries a score',
    short: 'No dish scores came back',
    part: 'Ratings',
    pages: ['menu', 'polls', 'dashboard'],
    stops: 'Showing a score under a dish',
    works: 'The menu and the poll itself',
    what: 'The ratings route answered, but no dish in the catalogue has a score.',
    means: 'Every dish reads "No ratings yet". Nothing is broken; nobody has rated a dish yet.',
    next: 'It clears when the first score is saved.',
  },
  slow: {
    title: 'Checks were slow',
    short: 'Checks were slow',
    part: 'Speed',
    pages: [],
    stops: 'Nothing',
    works: 'Everything',
    what: 'At least one request took over 5 seconds.',
    means: 'Slow is not an outage. The page may take a moment longer.',
    next: 'Nothing to do. It is a warning, not an incident.',
  },
};

/**
 * When several routes fail together, the first matching class names the
 * incident: a spent quota outranks a plain database error.
 */
const CLASS_RANK = {
  d1_read_limit: 9,
  d1_write_limit: 8,
  d1_schema: 7,
  d1_unreachable: 6,
  d1_error: 5,
  worker_down: 4,
  bad_shape: 3,
  no_ratings: 2,
};

// A quota message names which of the two limits it is: "daily read limit" and
// "daily write limit" are different incidents with different waits.
const FREE_READS = /read limit|reads per day|too many reads|daily read|exceed\w*[^.]{0,40}\breads?\b/i;
const FREE_WRITES = /write limit|writes per day|too many writes|daily write|exceed\w*[^.]{0,40}\bwrites?\b/i;
const SCHEMA_ERROR =
  /no such table|no such column|no such index|syntax error|has no column named|migration|constraint failed/i;
const NETWORK_ERROR =
  /fetch failed|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timeout|timed out|aborted|socket|connect/i;
const UNREACHABLE = /db_unreachable|unreachable|could not open|could not reach|connection (refused|reset)|not available/i;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function checkOk(check) {
  if (!check) return false;
  if (typeof check.ok === 'boolean') {
    if (!check.ok) return false;
    const status = Number(check.status);
    if (!Number.isFinite(status) || status === 0) return true;
    return status >= 200 && status < 300;
  }
  const status = Number(check.status);
  return Number.isFinite(status) && status >= 200 && status < 300;
}

export function checkFailed(check) {
  return !checkOk(check);
}

export function checkSlow(check) {
  return checkOk(check) && Number(check.ms) > SLOW_MS;
}

/** A check that came back 2xx: the route answered, whatever it found. */
export function checkAnswered(check) {
  const status = Number(check && check.status);
  return Number.isFinite(status) && status >= 200 && status < 300;
}

/** A check that failed once and has not failed twice yet. */
export function checkPending(check) {
  return checkFailed(check) && check && check.confirmed === false;
}

/**
 * A rollover failure: menu-all.json still holds yesterday or /api/menu/day has
 * no day for today, inside the rollover window. It is pending, not an incident,
 * while the new day's first scrape and D1 copy land.
 */
export function rolloverPendingCheck(check, run = null) {
  if (!check || !checkFailed(check)) return false;
  const at = atMs(check);
  if (!Number.isFinite(at) || !inMenuRollover(at)) return false;
  if (check.rollover === false) return false;
  const key = classifyCheck(check);
  const detail = String(check.detail || check.body || '');
  if (key === 'menu_stale') {
    return check.name === 'menu-fresh' && /has no day for|has lunch on \d+ of 2 lines/i.test(detail);
  }
  if (key === 'bad_shape' && check.name === 'menu-day' && /no day for/i.test(detail)) {
    if (check.rollover === true) return true;
    const file = Array.isArray(run) ? run.find((entry) => entry.name === 'menu-fresh') : null;
    if (!file) return true;
    if (checkOk(file)) return true;
    return rolloverPendingCheck(file, run);
  }
  return false;
}

export function checkLabel(name) {
  const def = CHECKS.find((c) => c.name === name);
  return def ? def.label : String(name);
}

export function groupOf(name) {
  const found = Object.entries(GROUPS).find(([, members]) => members.includes(name));
  return found ? found[0] : 'ratings';
}

/** The pages a failed check is felt on. */
export function pagesOf(check) {
  if (check && Array.isArray(check.pages) && check.pages.length) return check.pages;
  const key = classifyCheck(check);
  const info = key ? CLASSES[key] : null;
  return info && Array.isArray(info.pages) ? info.pages : [];
}

/**
 * The class of a failed check, read from what the failure actually says.
 *
 * A probe that can prove its own cause writes it as `reason`. Otherwise the
 * body text decides. An empty answer is never enough on its own: only a probe
 * that checked the shape reports `bad_shape`, and a quiet day with no ratings is
 * `no_ratings` (nobody has rated), not a database failure.
 */
export function classifyCheck(check) {
  if (!check) return null;
  if (checkFailed(check)) {
    if (check.reason && CLASSES[check.reason]) return check.reason;
    const body = String(check.body || check.detail || '');
    if (FREE_READS.test(body)) return 'd1_read_limit';
    if (FREE_WRITES.test(body)) return 'd1_write_limit';
    if (SCHEMA_ERROR.test(body)) return 'd1_schema';
    if (UNREACHABLE.test(body)) return 'd1_unreachable';

    const group = groupOf(check.name);
    if (group === 'pages' || group === 'site') return check.name === 'site' ? 'site_down' : 'page_down';
    // A file that did not answer is a missing script; a file that answered with
    // the wrong version is a mismatch. They are different breaks.
    if (group === 'assets') {
      return !checkAnswered(check) || NETWORK_ERROR.test(body) ? 'page_script' : 'asset_mismatch';
    }
    if (group === 'menu') return check.name === 'build-fresh' ? 'build_stale' : 'menu_stale';
    if (!checkAnswered(check)) return NETWORK_ERROR.test(body) ? 'worker_down' : 'd1_error';
    // The route answered. An empty answer is only "no ratings yet" when it is
    // the content check that said so; anything else is a shape problem.
    if (check.content) return 'no_ratings';
    return 'bad_shape';
  }
  if (checkSlow(check)) return 'slow';
  return null;
}

export function classTitle(key) {
  return (CLASSES[key] || CLASSES.d1_error).title;
}

// --- checking a route's answer -------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The shape a route must answer with, as a short reason or ''. It checks the
 * fields the page reads, and the content that must exist: a dish list with no
 * dishes or a menu day with no dishes is wrong, while an empty ratings map is a
 * quiet day and is fine.
 */
export function checkShape(shape, data, day) {
  const d = data && typeof data === 'object' ? data : null;
  if (!d) return 'the answer is not an object';
  switch (shape) {
    case 'health':
      return d.ok === true ? '' : 'the database did not say it is up';
    case 'stats':
      if (typeof d.totalRatings !== 'number') return 'no totalRatings';
      if (typeof d.raters !== 'number') return 'no raters';
      if (!Number.isFinite(Number(d.catalogue)) || Number(d.catalogue) === 0) return 'the catalogue is empty';
      if (!DATE_RE.test(String(d.date))) return 'no date';
      if (!Array.isArray(d.stations)) return 'no stations';
      if (!d.today || typeof d.today.totalRatings !== 'number') return 'no today block';
      return '';
    case 'ratings':
      if (Array.isArray(d.ratings) || !d.ratings || typeof d.ratings !== 'object') return 'no ratings map';
      for (const entry of Object.values(d.ratings)) {
        if (!entry || typeof entry.count !== 'number' || typeof entry.average !== 'number') {
          return 'a rating has no count or average';
        }
      }
      return '';
    case 'dishes':
      if (!Array.isArray(d.dishes)) return 'no dishes array';
      if (!d.dishes.length) return 'the dish list is empty';
      for (const dish of d.dishes) {
        if (!dish || typeof dish.id !== 'string' || typeof dish.count !== 'number') {
          return 'a dish has no id or count';
        }
      }
      return '';
    case 'scored':
      if (!Array.isArray(d.dishes)) return 'no dishes array';
      if (!d.dishes.some((dish) => Number(dish && dish.count) > 0)) return 'no dish carries a score';
      return '';
    case 'menuDay': {
      if (day && String(d.date) !== day) return `the menu answered ${d.date}, not ${day}`;
      const today = d.days && d.days[day];
      if (!today || typeof today !== 'object') return `the menu has no day for ${day}`;
      // The meals are objects of lines (classicKitchen, globalFare), each a list.
      const dishes = Object.values(today)
        .filter((meal) => meal && typeof meal === 'object')
        .flatMap((meal) => Object.values(meal))
        .flatMap((line) => (Array.isArray(line) ? line : []));
      if (!dishes.length) return `the menu for ${day} has no dishes`;
      return '';
    }
    case 'votesDay':
      if (typeof d.open !== 'boolean') return 'no open flag';
      if (!d.split || typeof d.split.classicKitchen !== 'number' || typeof d.split.globalFare !== 'number') {
        return 'no split';
      }
      if (day && d.date && String(d.date) !== day) return `the poll answered ${d.date}, not ${day}`;
      return '';
    case 'sideScores':
      if (!d.scores || typeof d.scores !== 'object') return 'no side scores';
      if (!d.scores.classicKitchen || typeof d.scores.classicKitchen.n !== 'number') {
        return 'no Classic Kitchen score';
      }
      if (!d.scores.globalFare || typeof d.scores.globalFare.n !== 'number') {
        return 'no Global Fare score';
      }
      return '';
    case 'leaderboard':
      if (!Array.isArray(d.dishes)) return 'no dishes array';
      if (!d.totals || typeof d.totals.ratings !== 'number') return 'no totals';
      return '';
    default:
      return '';
  }
}

// --- the run --------------------------------------------------------------

/** The hall is in Vermont, so "today" is the school's day, not the UTC day. */
export const SCHOOL_TZ = 'America/New_York';
export function schoolDay(nowMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: SCHOOL_TZ }).format(new Date(nowMs));
}

/** New York's wall-clock fields read as if they were UTC, for offset math. */
function schoolWallMs(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SCHOOL_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const read = (type) => Number((parts.find((part) => part.type === type) || {}).value);
  return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'));
}

/** The UTC instant of the hall's midnight that starts the day holding `nowMs`. */
export function schoolDayStartMs(nowMs) {
  const day = schoolDay(nowMs);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight)) return NaN;
  let at = midnight;
  for (let step = 0; step < 2; step += 1) at = midnight - (schoolWallMs(at) - at);
  return at;
}

/**
 * The daily rollover window. The dated checks switch to the new school day at
 * the hall's midnight, while the first scrape and the D1 copy for that day are
 * still a few minutes away. In December this runs from 05:00Z to 06:30Z.
 */
export const ROLLOVER_GRACE_MS = 90 * MIN_MS;
export function inMenuRollover(nowMs) {
  const now = Number(nowMs);
  const start = schoolDayStartMs(now);
  return Number.isFinite(now) && Number.isFinite(start) && now >= start && now < start + ROLLOVER_GRACE_MS;
}

/** One calendar step on a YYYY-MM-DD school date. */
function shiftDay(day, delta) {
  const at = Date.parse(`${day}T12:00:00Z`);
  if (!Number.isFinite(at)) return '';
  return new Date(at + delta * DAY_MS).toISOString().slice(0, 10);
}

/** The last weekday before `day`: Monday's previous serving day is Friday. */
function previousServingDay(day) {
  let prev = shiftDay(day, -1);
  for (let step = 0; step < 4; step += 1) {
    const weekday = new Date(`${prev}T12:00:00Z`).getUTCDay();
    if (weekday >= 1 && weekday <= 5) return prev;
    prev = shiftDay(prev, -1);
  }
  return prev;
}

/**
 * True when a Monday-to-Friday day in the hall's own clock has begun since
 * `sinceMs`. The hall serves no menu at the weekend, so the menu does not change
 * then and the build has nothing to write; the first serving day after a write
 * is what makes an old file late.
 */
export function servingDaySince(sinceMs, nowMs) {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs)) return false;
  const writtenOn = schoolDay(sinceMs);
  const today = schoolDay(nowMs);
  if (today <= writtenOn) return false;
  // Walk the days after the write, at the school's own midnight. A whole week
  // always holds a weekday, so seven steps decide it.
  let at = Date.parse(`${writtenOn}T00:00:00Z`);
  if (!Number.isFinite(at)) return false;
  for (let step = 0; step < 8; step += 1) {
    at += DAY_MS;
    const date = new Date(at).toISOString().slice(0, 10);
    if (date > today) return false;
    const weekday = new Date(at).getUTCDay();
    if (weekday >= 1 && weekday <= 5) return true;
  }
  return false;
}

/** The file the menu build writes on every run: when the last build ran, in UTC. */
export const BUILD_STAMP_PATH = '/menu-build.json';
/** The update workflow's own last runs, read while no stamp file answers yet. */
export const BUILD_RUNS_URL =
  'https://api.github.com/repos/amos-donn/hilltoppers-menu/actions/workflows/update-menu.yml/runs?per_page=1';
/** More than this since the last build is late: a day, with an hour of slack. */
export const BUILD_LATE_MS = DAY_MS + HOUR_MS;

/** "25 hours", "1 hour", "under an hour": an age a person can read. */
function hoursAgo(ms) {
  const hours = Math.round(Math.max(0, ms) / HOUR_MS);
  if (hours < 1) return 'under an hour';
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/**
 * Is the menu build late? The build writes the menu only when the data changed,
 * so the menu file's own time is the data's time, not the build's: on 14
 * December 2026 the nightly build ran and found the same data, the file stood at
 * 25 hours, and this check called a healthy build stale.
 *
 * Three answers, in this order, and the first that exists decides:
 *   - the stamp the build writes on every run (`menu-build.json`);
 *   - the update workflow's last run, while no stamp file exists yet;
 *   - the menu file's own write time, as the last resort.
 * A stamp or a workflow run is late after a flat 26 hours. The file's date is
 * late only after a Monday-to-Friday day has begun since it was written, because
 * a weekend brings no new menu for it to hold.
 */
export function buildState({ stampMs = NaN, runMs = NaN, updatedAtMs = NaN, nowMs = Date.now() } = {}) {
  const now = Number(nowMs);
  if (Number.isFinite(stampMs)) {
    const age = now - stampMs;
    return { built: age <= BUILD_LATE_MS, detail: `the build ran ${hoursAgo(age)} ago`, source: 'stamp' };
  }
  if (Number.isFinite(runMs)) {
    const age = now - runMs;
    return {
      built: age <= BUILD_LATE_MS,
      detail: `the update workflow last ran ${hoursAgo(age)} ago`,
      source: 'workflow',
    };
  }
  if (Number.isFinite(updatedAtMs)) {
    const age = now - updatedAtMs;
    const late = age > BUILD_LATE_MS && servingDaySince(updatedAtMs, now);
    return { built: !late, detail: `the file was written ${hoursAgo(age)} ago`, source: 'file' };
  }
  return { built: false, detail: 'the file has no build time', source: 'none' };
}

const minute = (ms) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function urlFor(def, day) {
  const origin = def.origin === 'site' ? SITE_ORIGIN : WORKER_ORIGIN;
  const query = def.dated ? `?date=${day}` : '';
  return `${origin}${def.path}${query}`;
}

async function fetchText(url, fetchImpl, timeoutMs, headers) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0;
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller ? controller.signal : undefined,
      headers: headers || { accept: '*/*' },
    });
    return { status: response.status, ok: response.ok, body: await response.text() };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function record(name, at, started, ok, status, extra = {}) {
  return { name, at, ok, status, ms: Date.now() - started, ...extra };
}

function reasonOf(error) {
  const message = String((error && error.message) || error);
  return message.slice(0, 200);
}

/** One page: it answered, it is the real page, and its content markers are there. */
async function probePage(def, ctx, at) {
  const started = Date.now();
  const url = `${SITE_ORIGIN}${def.path}`;
  try {
    const result = await fetchText(url, ctx.fetch, ctx.timeoutMs, {
      accept: 'text/html,*/*',
      'user-agent': ctx.userAgent,
    });
    if (result.status < 200 || result.status >= 300) {
      return record(def.name, at, started, false, result.status, {
        body: result.body.slice(0, 200),
        pages: [def.page],
      });
    }
    const missing = (def.markers || []).filter((marker) => !result.body.includes(marker));
    if (result.body.length < (def.minBytes || 0) || missing.length) {
      const detail = missing.length
        ? `the page arrived without ${missing.map((m) => `“${m}”`).join(', ')}`
        : `the page arrived but only ${result.body.length} bytes long`;
      return record(def.name, at, started, false, result.status, {
        content: true,
        reason: 'page_script',
        detail,
        pages: [def.page],
      });
    }
    return record(def.name, at, started, true, result.status, { pages: [def.page] });
  } catch (error) {
    return record(def.name, at, started, false, 0, {
      body: reasonOf(error),
      pages: [def.page],
    });
  }
}

/** One Worker route: 200, JSON, and the shape the page reads. */
async function probeRoute(def, ctx, at, day) {
  const started = Date.now();
  const path = `${def.path}${def.dated ? `${def.path.includes('?') ? '&' : '?'}date=${day}` : ''}`;
  const url = `${WORKER_ORIGIN}${path}`;
  const pages = Array.isArray(def.pages) ? def.pages : undefined;

  try {
    const response = ctx.route
      ? await ctx.route(new Request(url, { headers: { accept: 'application/json' } }))
      : await ctx.fetch(url, { headers: { accept: 'application/json' } });
    const body = await response.text();
    const status = response.status;
    if (status < 200 || status >= 300) {
      return record(def.name, at, started, false, status, {
        body: body.slice(0, 200),
        pages,
      });
    }
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    const said = checkShape(def.shape, parsed, day);
    if (said) {
      // The menu file records a day the source reported as closed. The menu
      // route has no D1 row for it, and that is correct, not a bad shape.
      if (def.shape === 'menuDay' && ctx.menuClosed === day && said === `the menu has no day for ${day}`) {
        return record(def.name, at, started, true, status, {
          closed: true,
          detail: `${day} is closed: the dining hall serves no lunch`,
          pages,
        });
      }
      const contentMiss = def.shape === 'scored' && said === 'no dish carries a score';
      return record(def.name, at, started, false, status, {
        reason: contentMiss ? 'no_ratings' : 'bad_shape',
        content: true,
        detail: `${def.label} answered 200 but ${said}`,
        pages,
      });
    }
    return record(def.name, at, started, true, status, { pages });
  } catch (error) {
    return record(def.name, at, started, false, 0, { body: reasonOf(error), pages });
  }
}

async function fetchJson(url, ctx) {
  try {
    const result = await fetchText(url, ctx.fetch, ctx.timeoutMs, {
      accept: 'application/json',
      'user-agent': ctx.userAgent,
    });
    if (result.status < 200 || result.status >= 300) return null;
    return JSON.parse(result.body);
  } catch {
    return null;
  }
}

/**
 * When the menu build last ran: the stamp file the build writes on every run,
 * else the update workflow's own last run. Both are public and need no token.
 * A missing or unreadable answer is `NaN`, which falls to the next source.
 */
async function buildTimes(ctx) {
  const stamp = await fetchJson(`${WORKER_ORIGIN}${BUILD_STAMP_PATH}`, ctx);
  const stampMs = Date.parse(String((stamp && stamp.builtAt) || ''));
  if (Number.isFinite(stampMs)) return { stampMs, runMs: NaN };
  const runs = await fetchJson(BUILD_RUNS_URL, ctx);
  const newest = runs && Array.isArray(runs.workflow_runs) ? runs.workflow_runs[0] : null;
  const runMs = Date.parse(String((newest && (newest.created_at || newest.run_started_at)) || ''));
  return { stampMs: NaN, runMs };
}

/** The saved menu file: today is in it, and its newest build is not a day old. */
async function probeFile(def, ctx, at, day, nowMs) {
  const started = Date.now();
  const now = Number.isFinite(nowMs) ? nowMs : started;
  const rollover = inMenuRollover(now);
  const origin = def.origin === 'worker' ? WORKER_ORIGIN : SITE_ORIGIN;
  const url = `${origin}${def.path}`;
  let body;
  try {
    const result = await fetchText(url, ctx.fetch, ctx.timeoutMs, {
      accept: 'application/json',
      'user-agent': ctx.userAgent,
    });
    if (result.status < 200 || result.status >= 300) {
      const detail = `${def.label} returned ${result.status}`;
      return [
        record('menu-fresh', at, started, false, result.status, {
          content: true,
          reason: 'menu_stale',
          detail,
          ...(rollover ? { rollover: false } : {}),
          pages: ['menu', 'polls'],
        }),
        record('build-fresh', at, started, false, result.status, {
          content: true,
          reason: 'menu_stale',
          detail,
          ...(rollover ? { rollover: false } : {}),
          pages: ['menu', 'polls'],
        }),
      ];
    }
    body = result.body;
  } catch (error) {
    const detail = `${def.label} could not be read: ${reasonOf(error)}`;
    return [
      record('menu-fresh', at, started, false, 0, {
        content: true,
        reason: 'menu_stale',
        detail,
        ...(rollover ? { rollover: false } : {}),
        pages: ['menu', 'polls'],
      }),
      record('build-fresh', at, started, false, 0, {
        content: true,
        reason: 'menu_stale',
        detail,
        ...(rollover ? { rollover: false } : {}),
        pages: ['menu', 'polls'],
      }),
    ];
  }

  let data = null;
  try {
    data = JSON.parse(body);
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object' || !data.days) {
    const detail = `${def.label} is not the menu file`;
    return [
      record('menu-fresh', at, started, false, 200, {
        content: true,
        reason: 'menu_stale',
        detail,
        ...(rollover ? { rollover: false } : {}),
        pages: ['menu', 'polls'],
      }),
      record('build-fresh', at, started, false, 200, {
        content: true,
        reason: 'menu_stale',
        detail,
        ...(rollover ? { rollover: false } : {}),
        pages: ['menu', 'polls'],
      }),
    ];
  }

  const lunchLines = (entry) => {
    const lunch = entry && entry.lunch ? entry.lunch : null;
    return lunch
      ? [lunch.classicKitchen, lunch.globalFare].filter((line) => Array.isArray(line) && line.length > 0)
      : [];
  };
  const today = data.days[day] || null;
  const lines = lunchLines(today);
  // The scrape records a day with no menu at the source. That is a closed
  // day, not a stale menu: it passes with a closed detail and no content fail.
  const closedDays = Array.isArray(data.closedDays) ? data.closedDays : [];
  const closed = lines.length === 0 && closedDays.includes(day);
  ctx.menuClosed = closed ? day : null;
  const closedDetail = `${day} is closed: the dining hall serves no lunch`;
  const weekend = [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
  // A weekend is not a serving day, so a missing day there is not stale. A
  // weekday without its menu is: that is the file the pages fall back to.
  const fresh = weekend || closed ? true : Boolean(today && lines.length === 2);
  // A closure can leave the newest serving day several days back. During the
  // rollover window a gap of up to four days, or a closed previous day, waits
  // for the first scrape. Every day in that gap must be a weekend or recorded
  // closed: an unrecorded missing weekday stays an incident.
  const prevClosed = closedDays.includes(shiftDay(day, -1));
  const servingDays = Object.keys(data.days || {})
    .filter(
      (key) =>
        /^\d{4}-\d{2}-\d{2}$/.test(key) &&
        key < day &&
        lunchLines(data.days[key]).length === 2
    )
    .sort();
  const newestServing = servingDays[servingDays.length - 1] || '';
  let recentGap = false;
  let gapAccounted = false;
  if (newestServing) {
    const gap = Math.round(
      (Date.parse(`${day}T12:00:00Z`) - Date.parse(`${newestServing}T12:00:00Z`)) / DAY_MS
    );
    recentGap = gap >= 1 && gap <= 4;
    gapAccounted = true;
    for (let step = 1; step < gap; step += 1) {
      const missing = shiftDay(newestServing, step);
      const weekday = new Date(`${missing}T12:00:00Z`).getUTCDay();
      if (weekday !== 0 && weekday !== 6 && !closedDays.includes(missing)) {
        gapAccounted = false;
        break;
      }
    }
  }
  // The menu build stamp moves on every successful scrape. Once a scrape has
  // landed after the rollover, the normal rule decides; pending is only for
  // the moment before today's status has been recorded.
  const times = closed ? { stampMs: NaN, runMs: NaN } : await buildTimes(ctx);
  const scrapeLanded =
    Number.isFinite(times.stampMs) && times.stampMs >= schoolDayStartMs(now);
  const rolloverHit = rollover && !fresh && (recentGap || prevClosed) && gapAccounted && !scrapeLanded;
  const freshDetail = closed
    ? closedDetail
    : fresh
      ? weekend && !today
        ? `${day} is not a serving day, and the file holds the days around it`
        : `${day}, lunch on both lines`
      : today
        ? `${day} has lunch on ${lines.length} of 2 lines`
        : `${def.label} has no day for ${day}`;

  // The build writes the menu only when the data changed, so the menu file's own
  // time says when the data was written, not when the build ran. `buildState`
  // reads the build's stamp first, then the update workflow's last run, and only
  // then the file's own time. The file's own dates are still read by the check
  // above, so a file without today is caught there whatever the build says.
  const state = closed
    ? { built: true, detail: closedDetail }
    : buildState({
        ...times,
        updatedAtMs: Date.parse(data.updatedAt || ''),
        nowMs: now,
      });

  return [
    record('menu-fresh', at, started, fresh, 200, {
      detail: freshDetail,
      ...(closed ? { closed: true } : {}),
      ...(fresh ? {} : { content: true, reason: 'menu_stale', ...(rollover ? { rollover: rolloverHit } : {}) }),
      pages: ['menu', 'polls'],
    }),
    record('build-fresh', at, started, state.built, 200, {
      detail: state.detail,
      ...(closed ? { closed: true } : {}),
      ...(state.built ? {} : { content: true, reason: 'build_stale', pages: ['menu', 'polls', 'status'] }),
    }),
  ];
}

/**
 * The pages and the files they ask for. A page that asks for one version and
 * gets another is the mismatch that broke the phone bar once; a file that does
 * not answer at all is a page shell with no script behind it.
 */
async function probeAssets(def, ctx, at) {
  const started = Date.now();
  const all = PAGES;
  try {
    const statusPage = await fetchText(`${SITE_ORIGIN}/status`, ctx.fetch, ctx.timeoutMs, {
      accept: 'text/html',
      'user-agent': ctx.userAgent,
    });
    const bar = await fetchText(`${SITE_ORIGIN}/status-banner.js`, ctx.fetch, ctx.timeoutMs, {
      accept: '*/*',
      'user-agent': ctx.userAgent,
    });

    const askedOnStatus = /status-lib\.js\?v=(\d+)/.exec(statusPage.body || '');
    const askedInBar = /status-lib\.js\?v=(\d+)/.exec(bar.body || '');

    if (bar.status !== 200 || !bar.body) {
      return record(def.name, at, started, false, bar.status || 0, {
        content: true,
        reason: 'page_script',
        detail: 'status-banner.js did not answer, so no page can show the incident bar',
        pages: all,
      });
    }
    if (!askedInBar) {
      return record(def.name, at, started, false, 200, {
        content: true,
        reason: 'asset_mismatch',
        detail: 'status-banner.js names no status-lib.js version',
        pages: all,
      });
    }
    if (!askedOnStatus) {
      return record(def.name, at, started, false, statusPage.status || 0, {
        content: true,
        reason: 'asset_mismatch',
        detail: 'status.html names no status-lib.js version',
        pages: ['status'],
      });
    }
    if (askedOnStatus[1] !== askedInBar[1]) {
      return record(def.name, at, started, false, 200, {
        content: true,
        reason: 'asset_mismatch',
        detail: `status.html asks for status-lib.js?v=${askedOnStatus[1]} and the banner asks for ?v=${askedInBar[1]}`,
        pages: all,
      });
    }

    const lib = await fetchText(
      `${SITE_ORIGIN}/scripts/status-lib.js?v=${askedOnStatus[1]}`,
      ctx.fetch,
      ctx.timeoutMs,
      { accept: '*/*', 'user-agent': ctx.userAgent }
    );
    if (lib.status !== 200 || !lib.body) {
      return record(def.name, at, started, false, lib.status || 0, {
        content: true,
        reason: 'page_script',
        detail: `scripts/status-lib.js?v=${askedOnStatus[1]} returned ${lib.status || 'no answer'}`,
        pages: all,
      });
    }
    const shipped = /ASSET_VERSION = (\d+)/.exec(lib.body);
    if (!shipped || shipped[1] !== askedOnStatus[1]) {
      return record(def.name, at, started, false, 200, {
        content: true,
        reason: 'asset_mismatch',
        detail: shipped
          ? `the pages ask for status-lib.js?v=${askedOnStatus[1]} but the file says ${shipped[1]}`
          : 'status-lib.js does not name its version',
        pages: all,
      });
    }

    const resize = await fetchText(`${SITE_ORIGIN}/resize.js`, ctx.fetch, ctx.timeoutMs, {
      accept: '*/*',
      'user-agent': ctx.userAgent,
    });
    if (resize.status !== 200 || !(resize.body || '').includes('topping-content')) {
      return record(def.name, at, started, false, resize.status || 0, {
        content: true,
        reason: 'page_script',
        detail: `resize.js returned ${resize.status || 'no answer'}, so the embedded page cannot size itself`,
        pages: ['menu'],
      });
    }

    return record(def.name, at, started, true, 200, { detail: `all page files answer, v${askedOnStatus[1]} on both sides`, pages: all });
  } catch (error) {
    return record(def.name, at, started, false, 0, {
      content: true,
      reason: 'page_script',
      detail: reasonOf(error),
      pages: all,
    });
  }
}

async function probeOnce(def, ctx, at, day, nowMs) {
  switch (def.kind) {
    case 'page':
      return [await probePage(def, ctx, at)];
    case 'route':
      return [await probeRoute(def, ctx, at, day)];
    case 'file':
      return probeFile(def, ctx, at, day, nowMs);
    case 'assets':
      return [await probeAssets(def, ctx, at)];
    default:
      return [];
  }
}

/**
 * One round of checks. Both runners (the Worker's tick and the GitHub job) call
 * this, so there is one list and one behaviour.
 *
 * A failure is looked at a second time after `confirmGapMs`, and only a failure
 * that repeats is recorded as confirmed. One blip cannot raise a banner.
 */
export async function runChecks(options = {}) {
  const ctx = {
    fetch: options.fetch || fetch,
    route: options.route || null,
    timeoutMs: options.timeoutMs || 8000,
    userAgent: options.userAgent || 'hilltoppers-status-check (+https://github.com/amos-donn/hilltoppers-menu)',
    menuClosed: null,
  };
  const nowMs = options.now || Date.now();
  const day = options.day || schoolDay(nowMs);
  const at = minute(nowMs);
  const checkGap = options.gapMs === undefined ? TREND_GAP_MS : options.gapMs;
  const confirmGap = options.confirmGapMs === undefined ? CONFIRM_MS : options.confirmGapMs;
  const names = options.only ? new Set(options.only) : null;

  const firstPass = CHECKS.filter((def) => !def.second && (!names || names.has(def.name)));
  const secondPass = CHECKS.filter((def) => def.second && (!names || names.has(def.name)));

  const log = options.log || (() => {});
  let checks = [];
  for (const def of firstPass) {
    log(`probing ${def.name}`);
    checks.push(...(await probeOnce(def, ctx, at, day, nowMs)));
  }

  if (secondPass.length) {
    if (checkGap) await sleep(checkGap);
    for (const def of secondPass) {
      log(`probing ${def.name}`);
      checks.push(...(await probeOnce(def, ctx, at, day, nowMs)));
    }
  }

  // The second look: only what failed, one minute later. A gap of 0 means look
  // again at once (a test); null means no second look at all (never in a run).
  const failed = checks.filter((check) => checkFailed(check));
  if (failed.length && confirmGap !== null) {
    log(`confirming ${failed.map((check) => check.name).join(', ')}`);
    if (confirmGap) await sleep(confirmGap);
    const byName = new Map(checks.map((check) => [check.name, check]));
    for (const check of failed) {
      const def = CHECKS.find((entry) => entry.name === check.name);
      if (!def) continue;
      const again = await probeOnce(def, ctx, minute(Date.now()), day, nowMs);
      for (const retry of again) {
        const before = byName.get(retry.name);
        if (!before) continue;
        // The second look decides: a failure that repeats is confirmed, and a
        // failure that clears leaves a passed check with a note.
        byName.set(retry.name, {
          ...retry,
          at: before.at,
          confirmed: checkFailed(retry),
          ...(before.reason && !retry.ok ? { reason: before.reason } : {}),
        });
      }
    }
    checks = [...byName.values()];
  }

  // The rollover makes the old menu look stale until the first scrape lands.
  // Mark that missing-day pair as pending (one failed look), never an incident;
  // a real stale menu outside the window or from an unhealthy prior day stays red.
  const menuFreshCheck = checks.find((check) => check.name === 'menu-fresh');
  for (const check of checks) {
    if (!checkFailed(check)) continue;
    const when = atMs(check);
    if (!Number.isFinite(when) || !inMenuRollover(when)) continue;
    const key = classifyCheck(check);
    const detail = String(check.detail || check.body || '');
    let eligible = false;
    if (key === 'menu_stale' && check.name === 'menu-fresh' && /has no day for|has lunch on \d+ of 2 lines/i.test(detail)) {
      eligible = check.rollover === true || check.rollover === undefined;
    } else if (key === 'bad_shape' && check.name === 'menu-day' && /no day for/i.test(detail)) {
      const fileOk = !menuFreshCheck || checkOk(menuFreshCheck) || menuFreshCheck.rollover === true;
      eligible = check.rollover === true || (check.rollover === undefined && fileOk);
    }
    if (eligible) {
      check.confirmed = false;
      check.rollover = true;
    } else if (check.rollover === undefined && key === 'bad_shape' && check.name === 'menu-day') {
      check.rollover = false;
    }
  }

  return { checks, day };
}

// --- incidents ------------------------------------------------------------

function atMs(check) {
  const ms = Date.parse(check && check.at);
  return Number.isFinite(ms) ? ms : NaN;
}

export function sortChecks(checks) {
  return [...(checks || [])]
    .filter((c) => c && Number.isFinite(atMs(c)))
    .sort((a, b) => atMs(a) - atMs(b));
}

function utcDayStart(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatUtc(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes()
  )} UTC`;
}

export function formatDay(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]}`;
}

/**
 * The clock time a person reads ("9:30 am") in their own time zone, with the
 * day in front when it was not today. The page says UTC everywhere else; this
 * note is about the clock, so it reads like one.
 */
export function formatClock(ms, nowMs = Date.now()) {
  const at = Number(ms);
  if (!Number.isFinite(at)) return '';
  let text;
  try {
    text = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(
      new Date(at)
    );
  } catch {
    text = formatUtc(at).slice(11, 16);
  }
  text = text.replace(/([AP])M$/i, (_, letter) => `${letter.toLowerCase()}m`);
  return dayKey(at) === dayKey(nowMs) ? text : `${formatDay(at)}, ${text}`;
}

/**
 * The truth about the data file, not about the site: older than STALE_MS, or
 * with no check time at all, this returns a note that says so. A page that
 * cannot trust the file must never say the site is fine.
 */
export function staleInfo(payload, now = new Date()) {
  const source = payload || {};
  const last = Date.parse(source.lastCheckAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return null;
  if (!Number.isFinite(last)) {
    return { last: null, age: null, text: 'No check has been recorded.' };
  }
  const age = nowMs - last;
  if (age <= STALE_MS) return null;
  return { last, age, text: `Checks stopped: last check ${formatClock(last, nowMs)}.` };
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.round(ms / MIN_MS);
  if (minutes < 1) return 'under a minute';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours && rest) return `${hours}h ${rest}m`;
  if (hours) return `${hours}h`;
  return `${rest}m`;
}

// --- the hour card --------------------------------------------------------
// The card behind one bar of the history grid. It repeats the recorded hour and
// the recorded incidents, and nothing else: an hour it cannot read says no
// state at all.

/** The words an hour can say. Nothing is claimed about an hour beyond these. */
export const HOUR_WORDS = {
  green: 'All checks passed',
  amber: 'Slow answers',
  red: 'Failed checks',
  missed: 'No checks yet',
  later: 'Not reached yet',
};

/**
 * An amber hour is either slow or one that answered with nothing. The cell's
 * `reason` says which; a file written before that field existed has none, and
 * then the hour keeps the older wording rather than claim what it cannot tell.
 */
export function hourStateWords(state, reason) {
  if (state === 'amber' && reason === 'content') return CLASSES.no_ratings.title;
  return HOUR_WORDS[state] || '';
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad2 = (n) => String(n).padStart(2, '0');

/** "Fri 11 Dec, 14:00–15:00 UTC": the page names UTC everywhere, so this does too. */
export function hourRange(day, hour) {
  const from = Date.parse(`${day}T${pad2(hour)}:00:00Z`);
  if (!Number.isFinite(from)) return '';
  const ends = hour === 23 ? '24:00' : `${pad2(hour + 1)}:00`;
  return `${WEEKDAYS[new Date(from).getUTCDay()]} ${formatDay(from)}, ${pad2(hour)}:00–${ends} UTC`;
}

/** "07:05", the UTC clock time of an instant. */
function clockUtc(ms) {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** One span, with the day said once when both ends are on the same day. */
export function formatSpan(fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return '';
  if (dayKey(fromMs) === dayKey(toMs)) {
    return `${formatDay(fromMs)} ${clockUtc(fromMs)}–${clockUtc(toMs)} UTC`;
  }
  return `${formatUtc(fromMs)} – ${formatUtc(toMs)}`;
}

/**
 * The incidents whose span touches one UTC hour. An incident that ended as the
 * hour began, or starts as it ends, is not in it: nothing is widened to make a
 * bar look busier than the record says.
 */
export function incidentsInHour(incidents, day, hour, nowMs = Date.now()) {
  const from = Date.parse(`${day}T${pad2(hour)}:00:00Z`);
  if (!Number.isFinite(from)) return [];
  const to = from + HOUR_MS;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return (incidents || []).filter((incident) => {
    const start = Date.parse(incident && incident.start);
    if (!Number.isFinite(start)) return false;
    const end = incident.end ? Date.parse(incident.end) : now;
    if (!Number.isFinite(end)) return false;
    return start < to && end > from;
  });
}

/** One incident's line: its short name, its own span, and how long it lasted. */
export function incidentSpan(incident, nowMs = Date.now()) {
  const start = Date.parse(incident && incident.start);
  if (!Number.isFinite(start)) return '';
  const name = String(incident.short || incident.title || 'Incident');
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!incident.end) {
    return `${name} · from ${formatUtc(start)} · ${formatDuration(now - start)} so far`;
  }
  const end = Date.parse(incident.end);
  if (!Number.isFinite(end)) return name;
  return `${name} · ${formatSpan(start, end)} · lasted ${formatDuration(end - start)}`;
}

/**
 * What one bar's card says, in the order the page prints it: the hour, its
 * state in words, then up to two incidents that touched it and the count of the
 * rest. A quiet hour says "No incidents reported".
 */
export function hourCard(entry = {}) {
  const nowMs = Number.isFinite(Number(entry.now)) ? Number(entry.now) : Date.now();
  const found = incidentsInHour(entry.incidents, entry.day, Number(entry.hour), nowMs);
  const shown = found.slice(0, 2).map((incident) => incidentSpan(incident, nowMs));
  return {
    time: hourRange(entry.day, Number(entry.hour)),
    state: hourStateWords(entry.state, entry.reason),
    incidents: shown,
    more: found.length - shown.length,
    quiet: found.length === 0,
  };
}

/** The bar's own label: the card in one sentence, for a screen reader. */
export function hourLabel(entry = {}) {
  const card = hourCard(entry);
  const parts = [card.time, card.state].filter(Boolean);
  for (const incident of card.incidents) parts.push(incident.split(' · ')[0]);
  if (card.more) parts.push(`and ${card.more} more`);
  if (card.quiet) parts.push('No incidents reported');
  return parts.filter(Boolean).join('. ');
}

/** One percentage, shown only when checks are behind it. */
export function formatPercent(failed, made) {
  if (!made) return null;
  const pct = (failed / made) * 100;
  if (pct === 0) return '0%';
  if (pct < 0.1) return '<0.1%';
  const shown = pct.toFixed(1).replace(/\.0$/, '');
  return `${shown}%`;
}

/** A day's uptime, or nothing at all when no check was made that day. */
export function formatUptime(made, failed) {
  if (!made) return '';
  const passed = made - failed;
  const pct = Math.round((passed / made) * 1000) / 10;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}% uptime`;
}

/** group checks into runs: one run is one set of checks in the same UTC minute. */
export function groupRuns(checks) {
  const runs = [];
  for (const check of sortChecks(checks)) {
    const key = new Date(atMs(check)).toISOString().slice(0, 16);
    const last = runs[runs.length - 1];
    if (last && last.key === key) last.checks.push(check);
    else runs.push({ key, at: check.at, checks: [check] });
  }
  return runs;
}

/** A second sample of the same route that answered much slower than the first. */
export function slowTrend(checks) {
  const pairs = [
    ['stats', 'stats-again'],
    ['leaderboard', 'leaderboard-again'],
  ];
  for (const [first, second] of pairs) {
    const a = checks.find((c) => c.name === first);
    const b = checks.find((c) => c.name === second);
    if (!a || !b || checkFailed(a) || checkFailed(b)) continue;
    const fast = Number(a.ms) || 0;
    const slow = Number(b.ms) || 0;
    if (slow > fast * TREND_RATIO && slow - fast > TREND_MIN_MS) {
      return { route: first, label: checkLabel(first), first: fast, second: slow };
    }
  }
  return null;
}

function oneLine(value, max = 140) {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function pickClass(classes) {
  let best = classes[0];
  for (const key of classes) {
    if ((CLASS_RANK[key] || 0) > (CLASS_RANK[best] || 0)) best = key;
  }
  return best;
}

function evidenceText(check) {
  if (!check) return '';
  const label = checkLabel(check.name);
  if (check.content) return `${label} · ${oneLine(check.detail || 'no detail recorded')}`;
  const status = Number(check.status);
  const said = oneLine(check.body || check.detail || '');
  const returned = Number.isFinite(status) && status > 0 ? String(status) : 'no response';
  return `${label} returned ${returned}${said ? ` · ${said}` : ''}`;
}

/** The first line of a failure, for the incident's `evidence`. */
function makeIncident(group, entry, run) {
  const key = pickClass(entry.classes);
  const info = CLASSES[key] || CLASSES.d1_error;
  const first = entry.checks.find((c) => classifyCheck(c) === key) || entry.checks[0];
  const pages = [...new Set(entry.checks.flatMap((check) => pagesOf(check)))];
  return {
    id: `${run.at}-${group}`,
    start: run.at,
    end: null,
    group,
    class: key,
    part: info.part,
    title: info.title,
    short: info.short,
    stops: info.stops,
    works: info.works,
    what: info.what,
    means: info.means,
    next: info.next,
    quota: Boolean(info.quota),
    endsAt: info.quota ? new Date(quotaEndsAt(Date.parse(run.at))).toISOString().slice(0, 16) + 'Z' : null,
    pages: pages.length ? pages : info.pages || [],
    source: 'checks',
    evidence: evidenceText(first),
  };
}

/**
 * Runs of failed checks become one incident per part, not one per check. A
 * failure that has not been seen twice (`confirmed: false`) opens nothing.
 */
export function deriveIncidents(checks) {
  const runs = groupRuns(checks);
  const out = [];
  const open = new Map();

  for (const run of runs) {
    const failing = new Map();
    for (const check of run.checks) {
      if (check.confirmed === false) continue;
      if (rolloverPendingCheck(check, run.checks)) continue;
      const key = classifyCheck(check);
      if (!key || key === 'slow') continue;
      const group = groupOf(check.name);
      const entry = failing.get(group) || { classes: [], checks: [] };
      entry.classes.push(key);
      entry.checks.push(check);
      failing.set(group, entry);
    }

    for (const [group, entry] of failing) {
      if (!open.has(group)) open.set(group, makeIncident(group, entry, run));
    }

    for (const [group, incident] of [...open]) {
      if (failing.has(group)) continue;
      const members = run.checks.filter((check) => groupOf(check.name) === group);
      if (!members.length) continue;
      const passed = DATABASE_CLASSES.has(incident.class)
        ? members.every(checkAnswered)
        : members.every(checkOk);
      if (passed) {
        incident.end = run.at;
        out.push(incident);
        open.delete(group);
      }
    }
  }

  for (const incident of open.values()) out.push(incident);
  return out;
}

function overlaps(a, b) {
  const aEnd = a.end || '9999-12-31T23:59Z';
  const bEnd = b.end || '9999-12-31T23:59Z';
  return String(a.start) <= bEnd && String(b.start) <= aEnd;
}

/** The classes that mean a part of the site did not answer at all. */
const DATABASE_CLASSES = new Set(['d1_read_limit', 'd1_write_limit', 'd1_error', 'd1_unreachable', 'd1_schema', 'worker_down']);

/**
 * The first run after `after` where the group passed again. A database
 * incident is over as soon as the routes answer (2xx) again: a content check
 * that came back 200 and found no dish scores is a quiet day, not a database
 * that refused to read.
 */
function firstWellRun(checks, group, after, options = {}) {
  const passed = options.answered ? checkAnswered : checkOk;
  for (const run of groupRuns(checks)) {
    if (String(run.at) <= String(after)) continue;
    const members = run.checks.filter((check) => groupOf(check.name) === group);
    if (members.length && members.every(passed)) return run.at;
  }
  return null;
}

/**
 * When an incident ends, in UTC minutes. A quota incident cannot end before the
 * reset it waited for, so it ends at the reset, not at the tick that noticed.
 */
function closedAt(incident, at) {
  if (!DATABASE_CLASSES.has(incident && incident.class)) return at;
  if (!incident.quota) return at;
  const start = Date.parse(incident.start);
  if (!Number.isFinite(start)) return at;
  const resetMs = quotaEndsAt(start);
  if (!Number.isFinite(resetMs)) return at;
  const resetAt = new Date(resetMs).toISOString().slice(0, 16) + 'Z';
  return String(at) < String(resetAt) ? at : resetAt;
}

/**
 * The incident list: recorded incidents (the backfilled outage) plus the ones
 * the checks prove. A recorded incident with no end closes at the first run
 * where its part passed again, so nothing stays open after a recovery.
 */
export function incidentsFor(data) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const recorded = (source.incidents || []).filter((i) => i && i.start && i.source === 'backfill');
  const kept = recorded.map((incident) => {
    const copy = { ...incident, end: incident.end || null };
    const group = copy.group || groupOfOfPart(copy.part);
    if (!copy.end) {
      const byAnswer = DATABASE_CLASSES.has(copy.class);
      const closed = firstWellRun(checks, group, copy.start, { answered: byAnswer });
      if (closed) copy.end = closedAt(copy, closed);
    }
    return copy;
  });

  for (const incident of deriveIncidents(checks)) {
    const sameGroup = kept.some(
      (recordedOne) =>
        (recordedOne.group || groupOfOfPart(recordedOne.part)) === incident.group &&
        overlaps(recordedOne, incident)
    );
    if (!sameGroup) kept.push(incident);
  }

  return kept.sort((a, b) => String(b.start).localeCompare(String(a.start)));
}

function groupOfOfPart(part) {
  const key = String(part || '').toLowerCase();
  if (key.startsWith('account') || key.startsWith('database') || key.startsWith('ratings')) return 'ratings';
  if (key.startsWith('site')) return 'site';
  if (key.startsWith('page')) return 'pages';
  if (key.startsWith('menu')) return 'menu';
  return 'ratings';
}

function incidentCovers(incident, from, to, nowMs) {
  const start = Date.parse(incident.start);
  const end = incident.end ? Date.parse(incident.end) : nowMs;
  if (!Number.isFinite(start)) return false;
  return start < to && end >= from;
}

/** The hour states. `later` has not happened yet; `missed` has no checks. */

/**
 * One hour's state and, when it is not green, the reason the card reads.
 *
 * A failure is red. "No dish scores came back" is a content verdict on a route
 * that answered: amber, because nothing was down. Slow is amber only when it is
 * real and repeated: two slow checks, or the rising second sample the trend
 * catches. One slow answer in an hour of good ones is not a fault.
 */
function stateFromChecks(checksInHour, run = checksInHour) {
  // A rollover failure waiting for today's first scrape is pending, not a red
  // hour. Every real failure in the same hour still turns it red.
  const counted = checksInHour.filter((check) => !rolloverPendingCheck(check, run));
  const classes = counted.map(classifyCheck).filter(Boolean);
  if (classes.some((key) => key !== 'slow' && key !== 'no_ratings')) {
    return { state: 'red', reason: 'failed' };
  }
  if (classes.includes('no_ratings')) return { state: 'amber', reason: 'content' };
  const slow = classes.filter((key) => key === 'slow').length;
  if (slow >= SLOW_REPEATS || slowTrend(counted)) return { state: 'amber', reason: 'slow' };
  return { state: 'green' };
}

export function incidentView(incident) {
  const info = CLASSES[incident.class] || CLASSES.d1_error;
  const start = Date.parse(incident.start);
  const quotaLine =
    info.quota && !incident.end ? ` ${CLEARS(start)}` : '';
  return {
    id: incident.id || `${incident.start}-${incident.group || 'incident'}`,
    start: incident.start,
    end: incident.end || null,
    approximate: Boolean(incident.approximate),
    class: incident.class || 'd1_error',
    group: incident.group || groupOfOfPart(incident.part),
    part: incident.part || info.part,
    title: incident.title || info.title,
    short: incident.short || info.short,
    stops: incident.stops || info.stops,
    works: incident.works || info.works,
    what: incident.what || info.what,
    means: incident.means || info.means,
    meaning: incident.meaning || incident.means || info.means,
    next: `${incident.next || info.next}${quotaLine}`,
    quota: Boolean(info.quota),
    endsAt: incident.endsAt || null,
    pages: Array.isArray(incident.pages) && incident.pages.length ? incident.pages : info.pages || [],
    evidence: incident.evidence || '',
  };
}

/** Which open incident a page should banner, or null. */
export function openForPage(payload, page) {
  const source = payload || {};
  const key = PAGES.includes(page) ? page : 'menu';
  const byPage = source.openPages && typeof source.openPages === 'object' ? source.openPages : null;
  if (byPage) {
    if (byPage[key]) return byPage[key];
    // index.html carries both the menu and the dashboard.
    if (key === 'menu' && byPage.dashboard) return byPage.dashboard;
    return null;
  }
  // An older file carries one open incident and no page map.
  if (source.open && typeof source.open === 'object') return source.open;
  return null;
}

/** Bumps when an hour is missed, so a page does not go quiet about it. */
function hourMissed(fromMs, firstCheckMs, nowMs) {
  if (!Number.isFinite(fromMs)) return false;
  if (fromMs + HOUR_MS > nowMs) return false;
  if (!Number.isFinite(firstCheckMs) || fromMs < firstCheckMs) return false;
  return true;
}

function figureWindow(label, checks, from, to) {
  let made = 0;
  let failed = 0;
  for (const check of checks) {
    const t = atMs(check);
    if (t < from || t > to) continue;
    made += 1;
    if (checkFailed(check) && !rolloverPendingCheck(check, checks)) failed += 1;
  }
  return { label, made, failed };
}

// --- the page file --------------------------------------------------------

/**
 * The small file the pages read: the banner state, the three figures, one row
 * per day back to the archive start, the incidents, and the open incident for
 * each page.
 */
export function buildPayload(data, now = new Date()) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const nowMs = now.getTime();
  const incidents = incidentsFor(source).map(incidentView);
  const firstCheckAt = checks.length ? checks[0].at : null;
  const firstCheckMs = Date.parse(firstCheckAt);
  const todayStart = utcDayStart(nowMs);

  const windows = [
    figureWindow(WINDOW_LABELS[0], checks, todayStart, nowMs),
    figureWindow(WINDOW_LABELS[1], checks, todayStart - 6 * DAY_MS, nowMs),
    figureWindow(WINDOW_LABELS[2], checks, todayStart - 29 * DAY_MS, nowMs),
  ];

  const archiveStart = Date.parse(`${ARCHIVE_START}T00:00:00Z`);
  const rows = [];
  for (let dayStart = todayStart; dayStart >= archiveStart; dayStart -= DAY_MS) {
    const dayEnd = dayStart + DAY_MS;
    const dayChecks = checks.filter((check) => {
      const t = atMs(check);
      return t >= dayStart && t < dayEnd;
    });
    const made = dayChecks.length;
    const counted = dayChecks.filter((check) => !rolloverPendingCheck(check, checks));
    const failed = counted.filter(checkFailed).length;
    const slow = dayChecks.filter(checkSlow).length;

    const cells = [];
    let missed = 0;
    for (let hour = 0; hour < 24; hour++) {
      const from = dayStart + hour * HOUR_MS;
      const to = from + HOUR_MS;

      if (from >= nowMs) {
        cells.push({ state: 'later' });
        continue;
      }

      const inHour = dayChecks.filter((check) => {
        const t = atMs(check);
        return t >= from && t < to;
      });
      if (inHour.length) {
        cells.push({ ...stateFromChecks(inHour, checks), checked: true });
        continue;
      }

      const covering = incidents.find((incident) => incidentCovers(incident, from, to, nowMs));
      if (covering) {
        cells.push({
          state: 'red',
          reason: 'failed',
          note: `covered by an incident that started ${formatUtc(Date.parse(covering.start))}`,
        });
        continue;
      }

      if (hourMissed(from, firstCheckMs, nowMs)) {
        missed += 1;
        cells.push({ state: 'missed', note: 'the checks did not run in this hour' });
        continue;
      }

      cells.push({ state: 'green' });
    }

    // A content failure counts, but it does not paint the day red: the routes
    // answered, so the day is amber with the real made/failed numbers. A
    // rollover wait is neither: it is out of the failed and hard counts.
    const content = counted.filter(
      (check) => checkFailed(check) && classifyCheck(check) === 'no_ratings'
    ).length;
    // Slowness colours the day only when it is repeated, the same rule the hour
    // uses: one slow answer does not make today amber.
    const daySlow = slow >= SLOW_REPEATS || Boolean(slowTrend(dayChecks));

    rows.push({
      day: dayKey(dayStart),
      cells,
      made,
      failed,
      slow,
      missed,
      hard: failed - content,
      uptime: made ? ((made - failed) / made) * 100 : null,
      state:
        failed - content > 0
          ? 'bad'
          : failed > 0 || daySlow
            ? 'amber'
            : missed && !made
              ? 'unknown'
              : 'ok',
    });
  }

  const lastRun = groupRuns(checks).pop();
  const trend = lastRun ? slowTrend(lastRun.checks) : null;
  const openList = incidents.filter((incident) => !incident.end);
  const open = openList[0] || null;
  const openPages = {};
  for (const page of PAGES) {
    const found = openList.find(
      (incident) =>
        incident.pages.includes(page) || (page === 'menu' && incident.pages.includes('dashboard'))
    );
    openPages[page] = found
      ? {
          id: found.id,
          title: found.title,
          short: found.short,
          stops: found.stops,
          works: found.works,
          part: found.part,
          start: found.start,
          pages: found.pages,
        }
      : null;
  }

  const pending = [...new Set(checks.filter(checkPending).map((check) => checkLabel(check.name)))];
  const lastAt = checks.length ? checks[checks.length - 1].at : null;
  const closedCheck = checks.find(
    (check) => check.at === lastAt && checkOk(check) && check.closed && check.name === 'menu-fresh'
  );

  return {
    schema: SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    firstCheckAt,
    lastCheckAt: lastAt,
    archiveStart: ARCHIVE_START,
    windows,
    rows,
    incidents,
    notes: {
      days: rows.length,
      trend: trend ? `${trend.label} took ${trend.first} ms, then ${trend.second} ms` : null,
      open: open ? open.id : null,
      pending: pending.length ? pending.join(', ') : null,
      closed: closedCheck ? closedCheck.detail : null,
      runRows: RUN_ROWS,
    },
    // The banner reads this, so one file answers for the card and the bar.
    open,
    openPages,
  };
}

/** Which part an incident belongs to, for an incident that carries no group. */
function incidentGroup(incident) {
  return incident.group || groupOfOfPart(incident.part);
}

/**
 * One run against a list of incidents: a part that failed opens one incident if
 * none is open for it, and an incident closes at the run where its whole part
 * passes. Only a confirmed failure opens one, so a single blip raises nothing.
 */
export function advanceIncidents(incidents, runChecks, at) {
  // Every incident goes through `incidentView` again, so one recorded before a
  // class had its four plain lines gains them instead of showing blank labels.
  const list = (incidents || [])
    .filter((incident) => incident && incident.start)
    .map((incident) => incidentView(incident));
  const checks = sortChecks(runChecks);

  const failing = new Map();
  for (const check of checks) {
    if (check.confirmed === false) continue;
    if (rolloverPendingCheck(check, checks)) continue;
    const key = classifyCheck(check);
    if (!key || key === 'slow') continue;
    const group = groupOf(check.name);
    const entry = failing.get(group) || { classes: [], checks: [] };
    entry.classes.push(key);
    entry.checks.push(check);
    failing.set(group, entry);
  }

  for (const [group, entry] of failing) {
    const already = list.find((incident) => !incident.end && incidentGroup(incident) === group);
    if (!already) list.push(incidentView(makeIncident(group, entry, { at, checks })));
  }

  for (const incident of list) {
    if (incident.end) continue;
    const group = incidentGroup(incident);
    const members = checks.filter((check) => groupOf(check.name) === group);
    if (!members.length) continue;
    const passed = DATABASE_CLASSES.has(incident.class)
      ? members.every(checkAnswered)
      : members.every(checkOk);
    if (passed) incident.end = closedAt(incident, at);
  }

  return list.sort((a, b) => String(b.start).localeCompare(String(a.start)));
}

/** One row of the grid with no check on it yet. */
function emptyRow(day, nowMs) {
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const cells = [];
  for (let hour = 0; hour < 24; hour++) {
    cells.push(dayStart + hour * HOUR_MS >= nowMs ? { state: 'later' } : { state: 'green' });
  }
  return { day, cells, made: 0, failed: 0, slow: 0, missed: 0, hard: 0, uptime: null, state: 'ok' };
}

/**
 * The next state after one run of checks.
 *
 * This is what the Worker's five-minute tick calls: it takes the state it last
 * wrote (or, on the first tick, the page file the Action has been writing) and
 * folds in one run. Only the hour of the run and the day totals move, so the
 * tick is cheap however much history the file holds, and the hourly bars back
 * to the archive start are carried forward untouched.
 *
 * Two things are never invented: an hour keeps a red or amber cell it already
 * had when a later run in the same hour passes, and an hour with no checks says
 * so instead of staying green. The run time is the newest check's own `at`, so a
 * stopped tick cannot look fresh.
 */
export function advanceStatus(state, run, now = new Date()) {
  const nowMs = now.getTime();
  const checks = sortChecks((run && run.checks) || []);
  const base =
    state && Array.isArray(state.rows) && state.rows.length
      ? state
      : buildPayload({ schema: SCHEMA, checks: [], incidents: [] }, now);
  if (!checks.length) return base;

  const at = checks[checks.length - 1].at;
  const atDate = new Date(at);
  const day = dayKey(atDate);
  const hour = atDate.getUTCHours();
  const hourKey = `${day}T${String(hour).padStart(2, '0')}`;

  const rows = base.rows.map((row) => ({
    ...row,
    cells: row.cells.map((cell) => ({ ...cell })),
  }));
  let today = rows.find((row) => row.day === day);
  if (!today) {
    today = emptyRow(day, nowMs);
    rows.unshift(today);
    rows.sort((a, b) => String(b.day).localeCompare(String(a.day)));
  }

  const made = checks.length;
  // A rollover failure waiting for today's first scrape stays pending: it is
  // not in the hour's failed count, not in hard, and it cannot paint an hour
  // red. A real failure in the same run still counts and still goes red.
  const counted = checks.filter((check) => !rolloverPendingCheck(check, checks));
  const failed = counted.filter(checkFailed).length;
  const slow = checks.filter(checkSlow).length;
  const trend = slowTrend(checks);
  // A failed content check is a real failure in the counts, but it is not the
  // site being down: it gets an amber hour, not a red one.
  const content = counted.filter(
    (check) => checkFailed(check) && classifyCheck(check) === 'no_ratings'
  ).length;
  const hard = failed - content;

  const hours = { ...(base.hours || {}) };
  const bucket = { ...(hours[hourKey] || {}) };
  const existing = today.cells[hour];
  if (!hours[hourKey] && existing && (existing.state === 'red' || existing.state === 'amber')) {
    // The file already said this hour was bad. One green run does not undo that.
    bucket.inherited = existing.state;
  }
  bucket.made = (Number(bucket.made) || 0) + made;
  bucket.failed = (Number(bucket.failed) || 0) + failed;
  bucket.slow = (Number(bucket.slow) || 0) + slow;
  bucket.content = (Number(bucket.content) || 0) + content;
  hours[hourKey] = bucket;

  const bucketFailed = (Number(bucket.failed) || 0) - (Number(bucket.content) || 0);
  // One slow answer is a cold start, not an amber hour. Two slow answers in the
  // hour, or the rising second sample, make it amber. The count is the hour's
  // own, kept in the bucket, so two slow answers in two ticks add up.
  const slowReal = (Number(bucket.slow) || 0) >= SLOW_REPEATS || Boolean(trend);
  const cellState =
    bucket.inherited === 'red' || bucketFailed > 0
      ? 'red'
      : bucket.inherited === 'amber' || bucket.content > 0 || slowReal
      ? 'amber'
      : 'green';
  const cellReason =
    cellState === 'red'
      ? 'failed'
      : cellState === 'amber'
        ? bucket.content > 0
          ? 'content'
          : slowReal
            ? 'slow'
            : existing && existing.reason
        : null;
  today.cells[hour] = {
    state: cellState,
    checked: true,
    ...(cellReason ? { reason: cellReason } : {}),
  };

  // An hour that ended with no checks is not green: it says the checks did not
  // run. This is the only place the grid can learn that, because the tick is
  // the only thing that knows which hours it was awake for.
  const firstCheckMs = Date.parse(base.firstCheckAt || at);
  let missed = 0;
  for (let h = 0; h < hour; h++) {
    const key = `${day}T${String(h).padStart(2, '0')}`;
    if (hours[key]) continue;
    const cell = today.cells[h];
    if (!cell || cell.checked || cell.state === 'red' || cell.state === 'amber') continue;
    if (!Number.isFinite(firstCheckMs) || Date.parse(`${day}T00:00:00Z`) + h * HOUR_MS < firstCheckMs) continue;
    today.cells[h] = { state: 'missed', note: 'the checks did not run in this hour' };
    missed += 1;
  }

  today.made = (Number(today.made) || 0) + made;
  today.failed = (Number(today.failed) || 0) + failed;
  today.slow = (Number(today.slow) || 0) + slow;
  today.hard = (Number(today.hard) || 0) + hard;
  today.missed = (Number(today.missed) || 0) + missed;
  today.uptime = today.made ? ((today.made - today.failed) / today.made) * 100 : null;
  today.state = today.hard
    ? 'bad'
    : today.failed > 0 ||
        Number(today.slow) >= SLOW_REPEATS ||
        Boolean(trend) ||
        today.cells.some((cell) => cell.state === 'amber')
    ? 'amber'
    : today.cells.some((cell) => cell.state === 'missed')
    ? 'unknown'
    : 'ok';

  const todayStart = utcDayStart(nowMs);
  const windows = WINDOW_LABELS.map((label, index) => {
    const span = index === 0 ? 0 : index === 1 ? 6 : 29;
    const from = dayKey(todayStart - span * DAY_MS);
    let madeSum = 0;
    let failedSum = 0;
    for (const row of rows) {
      if (row.day < from || row.day > day) continue;
      madeSum += Number(row.made) || 0;
      failedSum += Number(row.failed) || 0;
    }
    return { label, made: madeSum, failed: failedSum };
  });

  const incidents = advanceIncidents(base.incidents, checks, at);
  const openList = incidents.filter((incident) => !incident.end);
  const open = openList[0] || null;
  const openPages = {};
  for (const page of PAGES) {
    const found = openList.find(
      (incident) =>
        Array.isArray(incident.pages) &&
        (incident.pages.includes(page) || (page === 'menu' && incident.pages.includes('dashboard')))
    );
    openPages[page] = found
      ? {
          id: found.id,
          title: found.title,
          short: found.short,
          stops: found.stops,
          works: found.works,
          part: found.part,
          start: found.start,
          pages: found.pages,
        }
      : null;
  }

  // Two days of hour buckets is more than the tick ever looks back over.
  const cutoff = dayKey(nowMs - 2 * DAY_MS);
  for (const key of Object.keys(hours)) {
    if (key.slice(0, 10) < cutoff) delete hours[key];
  }

  const pending = [...new Set(checks.filter(checkPending).map((check) => checkLabel(check.name)))];
  const closedCheck = checks.find(
    (check) => checkOk(check) && check.closed && check.name === 'menu-fresh'
  );

  return {
    schema: SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    firstCheckAt: base.firstCheckAt || checks[0].at,
    lastCheckAt: at,
    archiveStart: base.archiveStart || ARCHIVE_START,
    windows,
    rows,
    incidents,
    notes: {
      days: rows.length,
      trend: trend ? `${trend.label} took ${trend.first} ms, then ${trend.second} ms` : null,
      open: open ? open.id : null,
      pending: pending.length ? pending.join(', ') : null,
      closed: closedCheck ? closedCheck.detail : null,
      runRows: RUN_ROWS,
    },
    open,
    openPages,
    hours,
  };
}

// --- what the page draws --------------------------------------------------

function figureHtml(window) {
  const percent = formatPercent(window.failed, window.made);
  if (percent === null) {
    return (
      `<div class="figure"><h2 class="figure-label">${escapeHtml(window.label)}</h2>` +
      `<p class="figure-value is-none">No reports yet</p>` +
      `<p class="figure-note">no checks made in this window</p></div>`
    );
  }
  return (
    `<div class="figure"><h2 class="figure-label">${escapeHtml(window.label)}</h2>` +
    `<p class="figure-value">${percent}</p>` +
    `<p class="figure-note">${window.failed} failed of ${window.made.toLocaleString('en-US')} checks</p></div>`
  );
}

const ICON_OK = `<svg viewBox="0 0 20 20" width="YY" height="YY" aria-hidden="true" focusable="false">
<circle cx="10" cy="10" r="8.6" fill="none" stroke="currentColor" stroke-width="1.4"/>
<path d="M6.1 10.3l2.6 2.6 5.2-5.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_ALERT = `<svg viewBox="0 0 20 20" width="YY" height="YY" aria-hidden="true" focusable="false">
<circle cx="10" cy="10" r="8.6" fill="none" stroke="currentColor" stroke-width="1.4"/>
<path d="M10 5.4v5.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
<circle cx="10" cy="13.9" r="1" fill="currentColor"/>
</svg>`;

function icon(kind, size) {
  const source = kind === 'ok' ? ICON_OK : ICON_ALERT;
  return source.replaceAll('YY', String(size));
}

function uptimeText(percent) {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return '';
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}% uptime`;
}

function rowIcon(state) {
  if (state === 'bad') return `<span class="row-icon row-icon--bad">${icon('alert', 16)}</span>`;
  if (state === 'amber' || state === 'unknown') return `<span class="row-icon row-icon--amber">${icon('alert', 16)}</span>`;
  return `<span class="row-icon row-icon--ok">${icon('ok', 16)}</span>`;
}

/**
 * The wide state card. Green only when the file is fresh and nothing is open;
 * red for an open incident; amber when the checks stopped and no incident is
 * open, because then the page does not know the state of the site.
 */
function stateCard(payload, open, nowMs) {
  const stale = staleInfo(payload, new Date(nowMs));

  if (!open) {
    if (!stale) {
      return (
        `<div class="banner banner--ok" role="status">` +
        `<span class="banner-icon">${icon('ok', 20)}</span>` +
        `<div class="banner-text"><p class="banner-title">All systems operational</p>` +
        `<p class="banner-sub">No incident is open right now.</p></div></div>`
      );
    }
    const sub = stale.last
      ? `Last check ${formatClock(stale.last, nowMs)}. Nothing has been checked since, so this page cannot say the site works.`
      : 'No check has been recorded yet, so this page cannot say the site works.';
    return (
      `<div class="banner banner--stale" role="status">` +
      `<span class="banner-icon">${icon('alert', 20)}</span>` +
      `<div class="banner-text"><p class="banner-title">Checks stopped</p>` +
      `<p class="banner-sub">${escapeHtml(sub)}</p></div></div>`
    );
  }

  const start = Date.parse(open.start);
  return (
    `<div class="banner banner--bad" role="status">` +
    `<span class="banner-icon">${icon('alert', 20)}</span>` +
    `<div class="banner-text"><p class="banner-title">${escapeHtml(open.title)}</p>` +
    `<p class="banner-sub">${escapeHtml(open.part)} · started ${
      open.approximate ? 'about ' : ''
    }${escapeHtml(formatUtc(start))} · ongoing ${escapeHtml(formatDuration(nowMs - start))}</p>` +
    (stale ? `<p class="banner-note">${escapeHtml(stale.text)}</p>` : '') +
    `</div></div>`
  );
}

function historyHtml(payload, nowMs) {
  const rows = payload.rows || [];
  const incidents = Array.isArray(payload.incidents) ? payload.incidents : [];
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const body = rows
    .map((row) => {
      const day = escapeHtml(formatDay(Date.parse(`${row.day}T00:00:00Z`)));
      const bars = row.cells
        .map((cell, hour) => {
          // One bar is one button, so Tab reaches it and the card can follow it.
          // Its label is the card in one sentence, for a reader with no pointer.
          const label = hourLabel({
            day: row.day,
            hour,
            state: cell.state,
            reason: cell.reason,
            incidents,
            now,
          });
          return (
            `<button type="button" class="bar bar--${cell.state}" data-at="${row.day}T${String(
              hour
            ).padStart(2, '0')}"${cell.reason ? ` data-reason="${escapeHtml(cell.reason)}"` : ''} aria-label="${escapeHtml(label)}"></button>`
          );
        })
        .join('');
      const uptime = uptimeText(row.uptime);
      return (
        `<li class="row">` +
        `<div class="row-head">${rowIcon(row.state)}` +
        `<span class="row-day">${escapeHtml(formatDay(Date.parse(`${row.day}T00:00:00Z`)))}</span>` +
        (uptime ? `<span class="row-uptime">${escapeHtml(uptime)}</span>` : '') +
        `</div>` +
        `<div class="row-bars" role="group" aria-label="Hours of ${day}">${bars}</div>` +
        `</li>`
      );
    })
    .join('');

  const legend = [
    ['green', 'Every check passed'],
    ['amber', 'Slow or failed'],
    ['red', 'Incident covered this hour'],
    ['missed', 'Checks did not run'],
    ['later', 'Later today'],
  ]
    .map(
      ([state, text]) =>
        `<span class="legend-item"><span class="legend-key legend-key--${state}"></span>${escapeHtml(text)}</span>`
    )
    .join('');

  return (
    `<section class="history" aria-label="Checks by hour">` +
    `<div class="history-head"><h2 class="section-title">History</h2>` +
    `<span class="history-days">${rows.length} days</span></div>` +
    `<ul class="rows">${body}</ul>` +
    `<p class="legend">${legend}</p>` +
    (payload.notes && payload.notes.trend
      ? `<p class="history-note">Slow trend on the last run: ${escapeHtml(
          payload.notes.trend
        )}. Amber, not an incident.</p>`
      : '') +
    `<div class="bar-card" id="bar-card" role="tooltip" hidden></div>` +
    `</section>`
  );
}

function incidentHtml(incident, nowMs) {
  const start = Date.parse(incident.start);
  const end = incident.end ? Date.parse(incident.end) : null;
  const ongoing = !end;
  const duration = ongoing ? `${formatDuration(nowMs - start)} so far` : formatDuration(end - start);

  return (
    `<li class="incident">` +
    `<p class="incident-title">${escapeHtml(incident.title)}</p>` +
    `<p class="incident-meta">${escapeHtml(incident.part)} · started ${
      incident.approximate ? 'about ' : ''
    }${escapeHtml(formatUtc(start))} · ${ongoing ? 'ongoing' : `ended ${escapeHtml(formatUtc(end))}`} · lasted ${escapeHtml(
      duration
    )}</p>` +
    `<p class="incident-line"><span class="incident-key">What broke:</span> ${escapeHtml(incident.what)}</p>` +
    `<p class="incident-line"><span class="incident-key">What it means:</span> ${escapeHtml(incident.means)}</p>` +
    `<p class="incident-line"><span class="incident-key">What still works:</span> ${escapeHtml(incident.works)}</p>` +
    `<p class="incident-line"><span class="incident-key">What happens next:</span> ${escapeHtml(incident.next)}</p>` +
    (incident.evidence ? `<p class="incident-evidence">First failure: ${escapeHtml(incident.evidence)}</p>` : '') +
    `</li>`
  );
}

/** The whole status page body, as a string, from the small page file. */
export function renderStatusHtml(payload, now = new Date()) {
  const source = payload || { windows: [], rows: [], incidents: [], notes: {} };
  const nowMs = now.getTime();
  const incidents = Array.isArray(source.incidents) ? source.incidents : [];
  const open = incidents.find((incident) => !incident.end) || null;
  const generated = Date.parse(source.generatedAt);

  const list = incidents.length
    ? `<ul class="incident-list">${incidents.map((incident) => incidentHtml(incident, nowMs)).join('')}</ul>`
    : `<p class="empty">No incidents reported.</p>`;

  return (
    (Number.isFinite(generated) ? `<p class="updated">Updated ${escapeHtml(formatUtc(generated))}</p>` : '') +
    stateCard(source, open, nowMs) +
    `<p class="honesty">Before 9 December 2026 we did not check every hour. A green day means no incident was recorded.</p>` +
    `<section class="figures" aria-label="Downtime">${(source.windows || []).map(figureHtml).join('')}</section>` +
    historyHtml(source, nowMs) +
    `<section class="incidents" aria-label="Incidents"><h2 class="section-title">Incidents</h2>${list}</section>`
  );
}

/**
 * The red bar for the pages. It names the incident, says the one thing that
 * stopped and the one thing still working, and links to the status page. It
 * shows only on a page the incident is felt on: a dead poll does not banner the
 * menu. When nothing is open it says the checks stopped rather than claim all
 * is well. An empty string means show nothing.
 *
 * `framed` is true when the page is embedded in another page. Then the bar
 * opens the status page in a new tab instead of moving the frame: otherwise the
 * visitor loses the page they were on and has no way back out of the frame.
 */
export function bannerHtml(nowData, now = new Date(), page = 'menu', framed = false) {
  if (!nowData || typeof nowData !== 'object') return '';
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return '';
  const last = Date.parse(nowData.lastCheckAt);
  // A time from the future is not a check we can trust either.
  if (Number.isFinite(last) && last - nowMs > 5 * MIN_MS) return '';
  const timed = Number.isFinite(last);
  const stale = !timed || nowMs - last > STALE_MS;
  const open = openForPage(nowData, page);

  // A link that replaces the frame would trap the visitor inside it. In a frame
  // the status page opens beside it, and the frame stays on the page it shows.
  const link = framed ? 'href="./status" target="_blank" rel="noopener"' : 'href="./status"';

  if (!open || !open.title) {
    if (!stale) return '';
    const note = timed ? `Last check ${formatClock(last, nowMs)}` : 'No check time recorded';
    return (
      `<a class="incident-banner incident-banner--stale" ${link} role="status">` +
      `<span class="incident-banner-copy">` +
      `<span class="incident-banner-text">Checks stopped</span>` +
      `<span class="incident-banner-note">${escapeHtml(note)}. This page cannot say the site works.</span>` +
      `</span>` +
      `<svg class="incident-banner-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">` +
      `<path d="M2.5 8h10M8.5 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</svg></a>`
    );
  }

  const text = String(open.short || open.title);
  const parts = [];
  if (open.stops) parts.push(`Stopped: ${open.stops}`);
  if (open.works) parts.push(`Still works: ${open.works}`);
  const note = stale
    ? `Checks stopped: last check ${timed ? formatClock(last, nowMs) : 'none recorded'}`
    : parts.join(' · ');
  return (
    `<a class="incident-banner" ${link} role="status">` +
    `<span class="incident-banner-copy">` +
    `<span class="incident-banner-text">${escapeHtml(text)}</span>` +
    (note ? `<span class="incident-banner-note">${escapeHtml(note)}</span>` : '') +
    `</span>` +
    `<svg class="incident-banner-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">` +
    `<path d="M2.5 8h10M8.5 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg></a>`
  );
}

/** Styles the banner brings with it, so no page has to change its own CSS. */
export const BANNER_CSS = `
.incident-banner{display:flex;align-items:center;gap:8px;background:#b42318;color:#fff;
text-decoration:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
font-size:12px;line-height:1.35;font-weight:500;padding:7px 12px}
.incident-banner--stale{background:#9a6700}
.incident-banner:hover,.incident-banner:focus{background:#9f1f15;text-decoration:none;color:#fff}
.incident-banner--stale:hover,.incident-banner--stale:focus{background:#7d5300}
.incident-banner-copy{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}
.incident-banner-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident-banner-note{font-size:11px;font-weight:400;opacity:.92;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident-banner-arrow{flex:0 0 auto}
`;
