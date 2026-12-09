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
// Nothing here invents a fact. A class is read from the recorded check, and an
// hour is only coloured by a check or by an incident that covers it.

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** A check slower than this is amber, not an incident. */
export const SLOW_MS = 3000;
/** A second sample this much slower than the first is an amber trend. */
export const TREND_RATIO = 1.5;
export const TREND_MIN_MS = 200;
/** The banner hides when the newest check is older than this. */
export const STALE_MS = 45 * MIN_MS;
/** How much history status-data.json keeps. */
export const HISTORY_DAYS = 40;
/** How many days the grid shows. */
export const GRID_DAYS = 30;
/** Written into both data files, so a reader can tell the shapes apart. */
export const SCHEMA = 2;

export const SITE_ORIGIN = 'https://amos-donn.github.io/hilltoppers-menu';
export const WORKER_ORIGIN = 'https://hilltoppers-menu-ratings.amos-donn.workers.dev';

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

function firstWellRun(checks, group, after) {
  for (const run of groupRuns(checks)) {
    if (String(run.at) <= String(after)) continue;
    const members = run.checks.filter((check) => groupOf(check.name) === group);
    if (members.length && members.every(checkOk)) return run.at;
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
      const closed = firstWellRun(checks, group, copy.start);
      if (closed) copy.end = closed;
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

const CELL_TEXT = {
  green: 'every check passed',
  amber: 'some checks failed or were slow',
  red: 'site or ratings were down',
  none: 'no report',
};

function stateFromChecks(checksInHour) {
  const classes = checksInHour.map(classifyCheck).filter(Boolean);
  if (classes.some((key) => key !== 'slow')) return 'red';
  if (classes.includes('slow') || slowTrend(checksInHour)) return 'amber';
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
 * The small file the page reads. It holds 30 rows of hour states, the three
 * figures and the incidents, so a phone downloads a few kilobytes rather than
 * forty days of raw checks.
 */
export function buildPayload(data, now = new Date()) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const nowMs = now.getTime();
  const incidents = incidentsFor(source).map(incidentView);
  const firstCheckAt = checks.length ? checks[0].at : null;
  const firstMs = firstCheckAt ? Date.parse(firstCheckAt) : NaN;
  const todayStart = utcDayStart(nowMs);

  const windows = [
    figureWindow('Downtime today (UTC)', checks, todayStart, nowMs),
    figureWindow('Downtime, last 7 days', checks, todayStart - 6 * DAY_MS, nowMs),
    figureWindow('Downtime, last 30 days', checks, todayStart - 29 * DAY_MS, nowMs),
  ];

  const rows = [];
  for (let i = 0; i < GRID_DAYS; i++) {
    const dayStart = todayStart - i * DAY_MS;
    const cells = [];
    for (let hour = 0; hour < 24; hour++) {
      const from = dayStart + hour * HOUR_MS;
      const to = from + HOUR_MS;
      const inHour = checks.filter((check) => {
        const t = atMs(check);
        return t >= from && t < to;
      });

      if (inHour.length) {
        const state = stateFromChecks(inHour);
        cells.push({ state, note: CELL_TEXT[state] });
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

      if (from >= nowMs) {
        cells.push({ state: 'none', note: 'not yet: this hour has not happened' });
        continue;
      }

      if (!Number.isFinite(firstMs) || to <= firstMs) {
        cells.push({ state: 'none', note: 'before monitoring started' });
        continue;
      }

      cells.push({ state: 'amber', note: 'monitoring was running, but no check landed in this hour' });
    }
    rows.push({ day: dayKey(dayStart), cells });
  }

  const lastRun = groupRuns(checks).pop();
  const trend = lastRun ? slowTrend(lastRun.checks) : null;
  const noReport = rows.reduce(
    (total, row) => total + row.cells.filter((cell) => cell.state === 'none').length,
    0
  );

  return {
    schema: SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    firstCheckAt,
    lastCheckAt: checks.length ? checks[checks.length - 1].at : null,
    windows,
    rows,
    incidents,
    notes: {
      noReportHours: noReport,
      gridHours: GRID_DAYS * 24,
      trend: trend ? `${trend.label} took ${trend.first} ms, then ${trend.second} ms` : null,
    },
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

function gridHtml(payload) {
  const hours = [];
  for (let hour = 0; hour < 24; hour++) {
    const label = hour % 6 === 0 ? String(hour).padStart(2, '0') : '';
    hours.push(`<th class="grid-hour" scope="col">${label}</th>`);
  }

  const body = payload.rows
    .map((row) => {
      const cells = row.cells
        .map((cell, hour) => {
          const time = `${row.day} ${String(hour).padStart(2, '0')}:00`;
          return (
            `<td class="grid-cell" title="${escapeHtml(`${time} UTC — ${cell.note}`)}">` +
            `<span class="cell cell--${cell.state}"><span class="sr">${escapeHtml(cell.note)}</span></span>` +
            `</td>`
          );
        })
        .join('');
      return `<tr><th class="grid-day" scope="row">${escapeHtml(
        formatDay(Date.parse(`${row.day}T00:00:00Z`))
      )}</th>${cells}</tr>`;
    })
    .join('');

  return (
    `<table class="grid"><thead><tr><th class="grid-day" scope="col">Day</th>${hours.join('')}</tr></thead>` +
    `<tbody>${body}</tbody></table>` +
    `<p class="grid-note">One bar per hour, UTC. ${payload.notes.noReportHours.toLocaleString(
      'en-US'
    )} of the last ${payload.notes.gridHours} hours are grey: monitoring had not started, or the hour has not happened.</p>` +
    `<p class="grid-note">A red hour is covered by an incident. It does not mean a check ran in that hour.</p>` +
    (payload.notes.trend
      ? `<p class="grid-note">Slow trend on the last run: ${escapeHtml(payload.notes.trend)}. Amber, not an incident.</p>`
      : '')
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

  const legendItems = [
    ['green', 'Every check passed'],
    ['amber', 'Some checks failed or were slow'],
    ['red', 'Site or ratings were down'],
    ['none', 'Grey: before monitoring started'],
  ]
    .map(
      ([state, text]) =>
        `<span class="legend-item"><span class="cell cell--${state}" aria-hidden="true"></span>${escapeHtml(
          text
        )}</span>`
    )
    .join('');

  const incidents = Array.isArray(source.incidents) ? source.incidents : [];
  const list = incidents.length
    ? `<ul class="incident-list">${incidents.map((incident) => incidentHtml(incident, nowMs)).join('')}</ul>`
    : `<p class="empty">No incidents reported.</p>`;

  const notes = source.notes || {};

  return (
    `<section class="figures" aria-label="Downtime">${(source.windows || []).map(figureHtml).join('')}</section>` +
    `<section class="legend" aria-label="Legend">${legendItems}</section>` +
    `<section class="grid-wrap" aria-label="Checks by hour, last ${GRID_DAYS} days">${gridHtml({
      rows: source.rows || [],
      notes: {
        noReportHours: Number(notes.noReportHours) || 0,
        gridHours: Number(notes.gridHours) || GRID_DAYS * 24,
        trend: notes.trend || null,
      },
    })}</section>` +
    `<section class="incidents" aria-label="Incidents"><h2 class="section-title">Incidents</h2>${list}</section>`
  );
}

/** Small red banner for every page. Empty string means show nothing. */
export function bannerHtml(nowData, now = new Date()) {
  if (!nowData || typeof nowData !== 'object') return '';
  const open = nowData.open;
  if (!open || !open.title) return '';
  const last = Date.parse(nowData.lastCheckAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(last) || !Number.isFinite(nowMs)) return '';
  if (nowMs - last > STALE_MS) return '';
  if (last - nowMs > 5 * MIN_MS) return '';

  const text = String(open.short || open.title);
  return (
    `<a class="incident-banner" href="./status" role="status">` +
    `<span class="incident-banner-text">${escapeHtml(text)}</span>` +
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
.incident-banner-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident-banner-arrow{flex:0 0 auto}
`;
