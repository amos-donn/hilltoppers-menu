// Shared status logic. It runs in the browser (status.html and the incident
// banner) and in Node (scripts/check-status.mjs and the tests), so it uses no
// imports and builds plain strings instead of touching the DOM.
//
// A check is one look at one thing:
//   { name, at, ok, status?, ms, body?, detail?, content? }
// `at` is the UTC minute. `ok` is the verdict the probe reached. An HTTP check
// also carries `status` and, when it failed, the first 200 characters of the
// body. A content check (the saved menu file, the scores in a route's reply)
// carries `detail` instead.
//
// Nothing here invents a fact. A class is read from the recorded check. A day
// is green when no incident was recorded on it, and a percentage appears only
// when checks are behind it.

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** A check slower than this is amber, not an incident. */
export const SLOW_MS = 3000;
/** A second sample this much slower than the first is an amber trend. */
export const TREND_RATIO = 1.5;
export const TREND_MIN_MS = 200;
/**
 * Older than this, the checks count as stopped. Nothing that shows health may
 * use a file older than this: the card and the banner say the checks stopped.
 */
export const STALE_MS = 45 * MIN_MS;
/** How much history status-data.json keeps. */
export const HISTORY_DAYS = 40;
/** The first day of the menu archive. The grid starts here. */
export const ARCHIVE_START = '2026-09-25';
/** Written into both data files, so a reader can tell the shapes apart. */
export const SCHEMA = 2;

export const SITE_ORIGIN = 'https://amos-donn.github.io/hilltoppers-menu';
export const WORKER_ORIGIN = 'https://hilltoppers-menu-ratings.amos-donn.workers.dev';

/** The three downtime windows, in the order the page draws them. */
export const WINDOW_LABELS = [
  'Downtime today (UTC)',
  'Downtime, last 7 days',
  'Downtime, last 30 days',
];

/** Everything the monitor looks at, every run. */
export const CHECKS = [
  { name: 'site', kind: 'http', group: 'site', label: 'menu page', origin: 'site', path: '/' },
  { name: 'polls-page', kind: 'http', group: 'pages', label: '/polls', origin: 'site', path: '/polls' },
  { name: 'status-page', kind: 'http', group: 'pages', label: '/status', origin: 'site', path: '/status' },
  { name: 'stats', kind: 'http', group: 'ratings', label: 'GET /api/stats', origin: 'worker', path: '/api/stats' },
  {
    name: 'stats-again',
    kind: 'http',
    group: 'ratings',
    second: true,
    label: 'GET /api/stats (second sample)',
    origin: 'worker',
    path: '/api/stats',
  },
  {
    name: 'leaderboard',
    kind: 'http',
    group: 'ratings',
    label: 'GET /api/leaderboard',
    origin: 'worker',
    path: '/api/leaderboard',
  },
  {
    name: 'leaderboard-again',
    kind: 'http',
    group: 'ratings',
    second: true,
    label: 'GET /api/leaderboard (second sample)',
    origin: 'worker',
    path: '/api/leaderboard',
  },
  {
    name: 'votes-day',
    kind: 'http',
    group: 'ratings',
    label: 'GET /api/votes/day',
    origin: 'worker',
    path: '/api/votes/day',
    dated: true,
  },
  {
    name: 'side-scores-day',
    kind: 'http',
    group: 'ratings',
    label: 'GET /api/side-scores/day',
    origin: 'worker',
    path: '/api/side-scores/day',
    dated: true,
  },
  {
    name: 'menu-day',
    kind: 'http',
    group: 'ratings',
    label: 'GET /api/menu/day',
    origin: 'worker',
    path: '/api/menu/day',
    dated: true,
  },
  {
    name: 'menu-stats',
    kind: 'http',
    group: 'ratings',
    label: 'GET /api/menu/stats',
    origin: 'worker',
    path: '/api/menu/stats',
  },
  { name: 'menu-fresh', kind: 'menu', group: 'menu', label: 'menu-all.json' },
  { name: 'ratings-present', kind: 'scores', group: 'ratings', label: 'scores in /api/dishes' },
];

/** A failed check raises one of these. One class, one title, one sentence. */
export const CLASSES = {
  site_down: {
    title: 'Site did not load',
    short: 'Site did not load',
    part: 'Site',
    meaning: 'GitHub Pages did not answer, so the menu could not be opened.',
  },
  page_down: {
    title: 'A page did not load',
    short: 'A page did not load',
    part: 'Pages',
    meaning: 'One page on the site did not answer while the rest did.',
  },
  worker_down: {
    title: 'Worker did not answer',
    short: 'Worker did not answer',
    part: 'Worker',
    meaning:
      'The ratings Worker did not reply, so ratings, votes and scores were unavailable. The menu still loaded from its saved file.',
  },
  d1_read_limit: {
    title: 'Ratings database is over the free daily read limit',
    short: 'Over the daily read limit',
    part: 'Account',
    meaning:
      'Cloudflare D1 refused reads because the account is over the free daily read limit. It clears at 07:00 pm local time. Every route that reads the database is affected until then.',
  },
  d1_error: {
    title: 'Ratings database returned an error',
    short: 'Ratings database error',
    part: 'Ratings database',
    meaning: 'The ratings database refused a read. The menu still loaded from its saved file.',
  },
  menu_stale: {
    title: "Today's menu is missing from the saved menu file",
    short: "Today's menu is missing",
    part: 'Menu file',
    meaning:
      'menu-all.json has no lunch for today, so the pages would show an empty day or an old one.',
  },
  no_ratings: {
    title: 'No dish scores came back',
    short: 'No dish scores',
    part: 'Ratings',
    meaning:
      'The ratings routes answered, but no dish carried a score, so the pages say "Ratings not available right now".',
  },
  slow: {
    title: 'Checks were slow',
    short: 'Checks were slow',
    part: 'Speed',
    meaning: 'At least one request took over 3 seconds. Slow is amber and is never an incident.',
  },
};

/** Checks that failed in the same part are one incident, not one each. */
export const GROUPS = {
  site: ['site'],
  pages: ['polls-page', 'status-page'],
  ratings: [
    'stats',
    'stats-again',
    'leaderboard',
    'leaderboard-again',
    'votes-day',
    'side-scores-day',
    'menu-day',
    'menu-stats',
    'ratings-present',
  ],
  menu: ['menu-fresh'],
};

/** When several routes fail together, the first matching class names the incident. */
const CLASS_RANK = {
  d1_read_limit: 5,
  d1_error: 4,
  worker_down: 3,
  no_ratings: 2,
};

const FREE_TIER =
  /(daily|free[- ]tier|free tier)[^.]{0,40}(read|reads|limit|quota)|read limit|reads per day|exceeded[^.]{0,30}(limit|quota)|too many reads/i;
const DATABASE_ERROR =
  /d1_error|sqlite|no such table|no such column|database|ratings are unavailable|internal error/i;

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

export function checkLabel(name) {
  const def = CHECKS.find((c) => c.name === name);
  return def ? def.label : String(name);
}

export function groupOf(name) {
  const found = Object.entries(GROUPS).find(([, members]) => members.includes(name));
  return found ? found[0] : 'ratings';
}

function databaseClass(check) {
  const body = String(check.body || check.detail || '');
  if (FREE_TIER.test(body)) return 'd1_read_limit';
  if (DATABASE_ERROR.test(body)) return 'd1_error';
  return 'worker_down';
}

/** The class of a failed check, read from the recorded facts only. */
export function classifyCheck(check) {
  if (!check) return null;
  if (checkFailed(check)) {
    switch (check.name) {
      case 'site':
        return 'site_down';
      case 'polls-page':
      case 'status-page':
        return 'page_down';
      case 'menu-fresh':
        return 'menu_stale';
      case 'ratings-present':
        return check.content ? 'no_ratings' : databaseClass(check);
      default:
        return databaseClass(check);
    }
  }
  if (checkSlow(check)) return 'slow';
  return null;
}

export function classTitle(key) {
  return (CLASSES[key] || CLASSES.d1_error).title;
}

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

/** group checks into runs: one run is one workflow run (same UTC minute). */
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

function makeIncident(group, entry, run) {
  const key = pickClass(entry.classes);
  const info = CLASSES[key];
  const first = entry.checks.find((c) => classifyCheck(c) === key) || entry.checks[0];
  const said = key === 'd1_error' || key === 'd1_read_limit' ? oneLine(first.body || first.detail || '') : '';
  return {
    id: `${run.at}-${group}`,
    start: run.at,
    end: null,
    group,
    class: key,
    part: info.part,
    title: info.title,
    short: info.short,
    meaning: said ? `${info.meaning} The route said: “${said}”.` : info.meaning,
    source: 'checks',
    evidence: evidenceText(first),
  };
}

/** Runs of failed checks become one incident per part, not one per check. */
export function deriveIncidents(checks) {
  const runs = groupRuns(checks);
  const out = [];
  const open = new Map();

  for (const run of runs) {
    const failing = new Map();
    for (const check of run.checks) {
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
      if (members.length && members.every(checkOk)) {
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
const DATABASE_CLASSES = new Set(['d1_read_limit', 'd1_error', 'worker_down']);

/** A check that came back 2xx: the route answered, whatever it found. */
function answered(check) {
  const status = Number(check && check.status);
  return Number.isFinite(status) && status >= 200 && status < 300;
}

/**
 * When an incident ends, in UTC minutes.
 *
 * A read-limit incident cannot end before the allowance resets at 00:00 UTC,
 * because nothing can read again until then. So when the database is seen
 * answering after that reset, the incident ends at the reset, not at the tick
 * that noticed. Any other incident ends at the run that saw it recover.
 */
function closedAt(incident, at) {
  if (!DATABASE_CLASSES.has(incident && incident.class)) return at;
  if (incident.class !== 'd1_read_limit') return at;
  const start = Date.parse(incident.start);
  if (!Number.isFinite(start)) return at;
  const startDate = new Date(start);
  const reset = Date.UTC(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth(),
    startDate.getUTCDate() + 1
  );
  const resetAt = new Date(reset).toISOString().slice(0, 16) + 'Z';
  return String(at) < String(resetAt) ? at : resetAt;
}

/**
 * The first run after `after` where the group passed again. A database
 * incident is over as soon as the routes answer (2xx) again: a content check
 * that came back 200 and found no dish scores is a quiet day, not a database
 * that refused to read.
 */
function firstWellRun(checks, group, after, options = {}) {
  const passed = options.answered ? answered : checkOk;
  for (const run of groupRuns(checks)) {
    if (String(run.at) <= String(after)) continue;
    const members = run.checks.filter((check) => groupOf(check.name) === group);
    if (members.length && members.every(passed)) return run.at;
  }
  return null;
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

/** The four hour states. `later` is an hour that has not happened yet. */
const CELL_TEXT = {
  green: 'no incident recorded',
  amber: 'some checks were slow or failed',
  red: 'site or ratings were down',
  later: 'later today',
};

function stateFromChecks(checksInHour) {
  const classes = checksInHour.map(classifyCheck).filter(Boolean);
  // "No dish scores came back" is a content verdict on a route that answered:
  // an amber hour, not a red one, because nothing was down.
  if (classes.some((key) => key !== 'slow' && key !== 'no_ratings')) return 'red';
  if (classes.length || slowTrend(checksInHour)) return 'amber';
  return 'green';
}

function incidentView(incident) {
  const info = CLASSES[incident.class] || CLASSES.d1_error;
  const title = incident.title || info.title;
  const meaning = incident.meaning || info.meaning;
  return {
    id: incident.id || `${incident.start}-${incident.group || 'incident'}`,
    start: incident.start,
    end: incident.end || null,
    approximate: Boolean(incident.approximate),
    class: incident.class || 'd1_error',
    part: incident.part || info.part,
    title,
    short: incident.short || info.short,
    meaning,
    evidence: incident.evidence || '',
  };
}

function figureWindow(label, checks, from, to) {
  let made = 0;
  let failed = 0;
  for (const check of checks) {
    const t = atMs(check);
    if (t < from || t > to) continue;
    made += 1;
    if (checkFailed(check)) failed += 1;
  }
  return { label, made, failed };
}

/**
 * The small file the page reads: the banner state, the three figures, one row
 * per day back to the archive start, and the incidents. A phone downloads a few
 * kilobytes rather than forty days of raw checks.
 */
export function buildPayload(data, now = new Date()) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const nowMs = now.getTime();
  const incidents = incidentsFor(source).map(incidentView);
  const firstCheckAt = checks.length ? checks[0].at : null;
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
    const failed = dayChecks.filter(checkFailed).length;
    const slow = dayChecks.filter(checkSlow).length;

    const cells = [];
    for (let hour = 0; hour < 24; hour++) {
      const from = dayStart + hour * HOUR_MS;
      const to = from + HOUR_MS;

      // An hour that has not happened is not green and not counted.
      if (from >= nowMs) {
        cells.push({ state: 'later' });
        continue;
      }

      const inHour = dayChecks.filter((check) => {
        const t = atMs(check);
        return t >= from && t < to;
      });
      if (inHour.length) {
        cells.push({ state: stateFromChecks(inHour), checked: true });
        continue;
      }

      const covering = incidents.find((incident) => incidentCovers(incident, from, to, nowMs));
      if (covering) {
        cells.push({
          state: 'red',
          note: `covered by an incident that started ${formatUtc(Date.parse(covering.start))}`,
        });
        continue;
      }

      // Nothing recorded and nothing wrong: green, with the reason in the tip.
      cells.push({ state: 'green' });
    }

    // A content failure counts, but it does not paint the day red: the routes
    // answered, so the day is amber with the real made/failed numbers.
    const content = dayChecks.filter(
      (check) => checkFailed(check) && classifyCheck(check) === 'no_ratings'
    ).length;

    rows.push({
      day: dayKey(dayStart),
      cells,
      made,
      failed,
      slow,
      hard: failed - content,
      uptime: made ? ((made - failed) / made) * 100 : null,
      state: failed - content > 0 ? 'bad' : failed > 0 || slow > 0 ? 'amber' : 'ok',
    });
  }

  const lastRun = groupRuns(checks).pop();
  const trend = lastRun ? slowTrend(lastRun.checks) : null;
  const open = incidents.find((incident) => !incident.end) || null;

  return {
    schema: SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    firstCheckAt,
    lastCheckAt: checks.length ? checks[checks.length - 1].at : null,
    archiveStart: ARCHIVE_START,
    windows,
    rows,
    incidents,
    notes: {
      days: rows.length,
      trend: trend ? `${trend.label} took ${trend.first} ms, then ${trend.second} ms` : null,
      open: open ? open.id : null,
    },
    // The banner reads this, so one file answers for the card and the bar.
    open: open
      ? {
          id: open.id,
          title: open.title,
          short: open.short,
          part: open.part,
          start: open.start,
        }
      : null,
  };
}

/** Which part an incident belongs to, for an incident that carries no group. */
function incidentGroup(incident) {
  return incident.group || groupOfOfPart(incident.part);
}

/**
 * One run against a list of incidents: a part that failed opens one incident if
 * none is open for it, and an incident closes at the run where its whole part
 * passes. That is the same rule `incidentsFor` applies to a file of checks, done
 * a run at a time so the Worker's tick never reads the whole history.
 */
export function advanceIncidents(incidents, runChecks, at) {
  const list = (incidents || []).filter((incident) => incident && incident.start).map((incident) => ({ ...incident }));
  const checks = sortChecks(runChecks);

  const failing = new Map();
  for (const check of checks) {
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

  // A database incident is over when the routes answer again, even if a content
  // check on the way back found nothing to score: this is the rule that lets a
  // read-limit incident close once the allowance resets.
  for (const incident of list) {
    if (incident.end) continue;
    const group = incidentGroup(incident);
    const members = checks.filter((check) => groupOf(check.name) === group);
    if (!members.length) continue;
    const passed = DATABASE_CLASSES.has(incident.class)
      ? members.every(answered)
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
  return { day, cells, made: 0, failed: 0, slow: 0, uptime: null, state: 'ok' };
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
 * had when a later run in the same hour passes, and the run time is the newest
 * check's own `at`, so a stopped tick cannot look fresh.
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
  const failed = checks.filter(checkFailed).length;
  const slow = checks.filter(checkSlow).length;
  const trend = slowTrend(checks);
  // A failed content check is a real failure in the counts, but it is not the
  // site being down: it gets an amber hour, not a red one.
  const content = checks.filter(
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
  const cellState =
    bucket.inherited === 'red' || bucketFailed > 0
      ? 'red'
      : bucket.inherited === 'amber' || bucket.content > 0 || bucket.slow > 0 || trend
      ? 'amber'
      : 'green';
  today.cells[hour] = { state: cellState, checked: true };

  today.made = (Number(today.made) || 0) + made;
  today.failed = (Number(today.failed) || 0) + failed;
  today.slow = (Number(today.slow) || 0) + slow;
  today.hard = (Number(today.hard) || 0) + hard;
  today.uptime = today.made ? ((today.made - today.failed) / today.made) * 100 : null;
  today.state = today.hard
    ? 'bad'
    : today.failed > 0 || today.slow > 0 || today.cells.some((cell) => cell.state === 'amber')
    ? 'amber'
    : 'ok';

  // Two days of hour buckets is more than the tick ever looks back over.
  const cutoff = dayKey(nowMs - 2 * DAY_MS);
  for (const key of Object.keys(hours)) {
    if (key.slice(0, 10) < cutoff) delete hours[key];
  }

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
  const open = incidents.find((incident) => !incident.end) || null;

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
    },
    open: open
      ? { id: open.id, title: open.title, short: open.short, part: open.part, start: open.start }
      : null,
    hours,
  };
}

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
  if (state === 'amber') return `<span class="row-icon row-icon--amber">${icon('alert', 16)}</span>`;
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

function historyHtml(payload) {
  const rows = payload.rows || [];
  const body = rows
    .map((row) => {
      const bars = row.cells
        .map((cell, hour) => {
          const time = `${row.day} ${String(hour).padStart(2, '0')}:00 UTC`;
          const note =
            cell.note ||
            (cell.checked && cell.state === 'green' ? 'every check passed' : CELL_TEXT[cell.state]) ||
            'no report';
          return `<span class="bar bar--${cell.state}" title="${escapeHtml(`${time} — ${note}`)}"></span>`;
        })
        .join('');
      const uptime = uptimeText(row.uptime);
      return (
        `<li class="row">` +
        `<div class="row-head">${rowIcon(row.state)}` +
        `<span class="row-day">${escapeHtml(formatDay(Date.parse(`${row.day}T00:00:00Z`)))}</span>` +
        (uptime ? `<span class="row-uptime">${escapeHtml(uptime)}</span>` : '') +
        `</div>` +
        `<div class="row-bars" aria-hidden="true">${bars}</div>` +
        `</li>`
      );
    })
    .join('');

  const legend = [
    ['green', 'Every check passed'],
    ['amber', 'Slow or failed'],
    ['red', 'Incident covered this hour'],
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
    `<p class="incident-meaning">${escapeHtml(incident.meaning)}</p>` +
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
    historyHtml(source) +
    `<section class="incidents" aria-label="Incidents"><h2 class="section-title">Incidents</h2>${list}</section>`
  );
}

/**
 * Small red banner for the other pages. Empty string means show nothing.
 *
 * An open incident keeps its banner even when the checks stopped, with a short
 * note saying so: hiding it would tell the reader the incident is over. The
 * banner is hidden only when the data is stale and nothing is open.
 */
export function bannerHtml(nowData, now = new Date()) {
  if (!nowData || typeof nowData !== 'object') return '';
  const open = nowData.open;
  if (!open || !open.title) return '';
  const last = Date.parse(nowData.lastCheckAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return '';
  const timed = Number.isFinite(last);
  // A time from the future is not a check we can trust either.
  if (timed && last - nowMs > 5 * MIN_MS) return '';

  // A missing time counts as stopped: the bar stays while an incident is open.
  const stale = !timed || nowMs - last > STALE_MS;
  const text = String(open.short || open.title);
  const note = !stale
    ? ''
    : timed
    ? `Checks stopped: last check ${formatClock(last, nowMs)}`
    : 'Checks stopped: no check time recorded';
  return (
    `<a class="incident-banner" href="./status" role="status">` +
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
.incident-banner:hover,.incident-banner:focus{background:#9f1f15;text-decoration:none;color:#fff}
.incident-banner-copy{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}
.incident-banner-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident-banner-note{font-size:11px;font-weight:400;opacity:.88;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident-banner-arrow{flex:0 0 auto}
`;
