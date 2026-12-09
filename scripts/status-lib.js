// Shared status logic. It runs in the browser (status.html and the incident
// banner) and in Node (scripts/check-status.mjs and the tests), so it uses no
// imports and builds plain strings instead of touching the DOM.
//
// A check is one request: { name, at, status, ms, body? }. `at` is the UTC
// minute, `body` is kept only when the request failed. Everything the page
// shows — the hour grid, the downtime figures and the incidents — is derived
// from those checks, so the page can never claim a check that was not made.

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

/** A check slower than this is amber, not an incident. */
export const SLOW_MS = 3000;
/** The banner hides when the newest check is older than this. */
export const STALE_MS = 45 * MIN_MS;
/** How much history status-data.json keeps. */
export const HISTORY_DAYS = 40;
/** How many days the grid shows. */
export const GRID_DAYS = 30;

/** The six checks, in order. `path` is appended to the site or Worker origin. */
export const CHECKS = [
  { name: 'site', part: 'site', label: 'menu page', origin: 'site', path: '/' },
  { name: 'poll-page', part: 'site', label: 'poll page', origin: 'site', path: '/polls' },
  { name: 'stats', part: 'database', label: 'GET /api/stats', origin: 'worker', path: '/api/stats' },
  { name: 'leaderboard', part: 'database', label: 'GET /api/leaderboard', origin: 'worker', path: '/api/leaderboard' },
  {
    name: 'votes-day',
    part: 'database',
    label: 'GET /api/votes/day',
    origin: 'worker',
    path: '/api/votes/day',
    dated: true,
  },
  {
    name: 'side-scores-day',
    part: 'database',
    label: 'GET /api/side-scores/day',
    origin: 'worker',
    path: '/api/side-scores/day',
    dated: true,
  },
];

export const SITE_ORIGIN = 'https://amos-donn.github.io/hilltoppers-menu';
export const WORKER_ORIGIN = 'https://hilltoppers-menu-ratings.amos-donn.workers.dev';

const PART_LABELS = {
  site: 'Site',
  worker: 'Worker',
  database: 'Ratings database',
};

const PART_TEXT = {
  site: {
    title: 'Site did not load',
    short: 'Site did not load',
    meaning:
      'GitHub Pages did not answer, so neither the menu nor the poll could be opened.',
  },
  worker: {
    title: 'Worker did not answer',
    short: 'Worker did not answer',
    meaning:
      'The ratings Worker did not reply, so the menu fell back to its saved file and ratings, votes and scores were not available.',
  },
  database: {
    title: 'Ratings database refused reads',
    short: 'Ratings database refused reads',
    meaning:
      'The ratings database could not be read, so the menu still loaded but ratings, votes and scores were not available.',
  },
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function checkOk(check) {
  const status = Number(check && check.status);
  return Number.isFinite(status) && status >= 200 && status < 300;
}

export function checkFailed(check) {
  return !checkOk(check);
}

export function checkSlow(check) {
  return checkOk(check) && Number(check.ms) > SLOW_MS;
}

/**
 * Which part a check belongs to. A Worker route that never answered, or that
 * answered with a 4xx or Cloudflare's own error page, is the Worker's fault; a
 * 5xx that carries the Worker's own ratings message is the database's.
 */
export function partOf(check) {
  const def = CHECKS.find((c) => c.name === check.name);
  const base = def ? def.part : 'database';
  if (base === 'site') return 'site';
  const status = Number(check.status);
  if (!Number.isFinite(status) || status === 0) return 'worker';
  if (status >= 400 && status < 500) return 'worker';
  if (status >= 500 && !/ratings are unavailable/i.test(String(check.body || ''))) return 'worker';
  return 'database';
}

export function checkLabel(name) {
  const def = CHECKS.find((c) => c.name === name);
  return def ? def.label : String(name);
}

export function partLabel(part) {
  return PART_LABELS[part] || 'Unknown part';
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

function ratingsDownIn(run) {
  const ratings = run.checks.filter((c) => partOf(c) !== 'site');
  const failed = ratings.filter(checkFailed);
  return failed.length >= 2 || (ratings.length > 0 && failed.length === ratings.length);
}

function siteDownIn(run) {
  return run.checks.some((c) => partOf(c) === 'site' && checkFailed(c));
}

function siteWellIn(run) {
  const site = run.checks.filter((c) => partOf(c) === 'site');
  return site.length > 0 && site.every(checkOk);
}

function ratingsWellIn(run) {
  const ratings = run.checks.filter((c) => partOf(c) !== 'site');
  return ratings.length > 0 && ratings.every(checkOk);
}

function incidentPart(run) {
  const ratings = run.checks.filter((c) => partOf(c) !== 'site');
  return ratings.some((c) => partOf(c) === 'worker') ? 'worker' : 'database';
}

function evidenceFor(run) {
  const failed = run.checks.filter(checkFailed).sort((a, b) => atMs(a) - atMs(b));
  const first = failed[0];
  if (!first) return null;
  return {
    name: first.name,
    label: checkLabel(first.name),
    status: Number(first.status) || 0,
    body: String(first.body || '').slice(0, 120),
  };
}

function makeIncident(part, run) {
  const text = PART_TEXT[part];
  return {
    id: `${run.at}-${part}`,
    start: run.at,
    end: null,
    part,
    title: text.title,
    short: text.short,
    meaning: text.meaning,
    source: 'checks',
    evidence: evidenceFor(run),
  };
}

/** Runs of failed checks become one incident per part, not one per check. */
export function deriveIncidents(checks) {
  const runs = groupRuns(checks);
  const out = [];
  let site = null;
  let ratings = null;

  for (const run of runs) {
    if (siteDownIn(run) && !site) site = makeIncident('site', run);
    else if (siteWellIn(run) && site) {
      site.end = run.at;
      out.push(site);
      site = null;
    }

    if (ratingsDownIn(run) && !ratings) ratings = makeIncident(incidentPart(run), run);
    else if (ratingsWellIn(run) && ratings) {
      ratings.end = run.at;
      out.push(ratings);
      ratings = null;
    }
  }

  if (site) out.push(site);
  if (ratings) out.push(ratings);
  return out;
}

function overlaps(a, b) {
  const aEnd = a.end || '9999-12-31T23:59Z';
  const bEnd = b.end || '9999-12-31T23:59Z';
  return String(a.start) <= bEnd && String(b.start) <= aEnd;
}

function firstWellRun(checks, part, after) {
  for (const run of groupRuns(checks)) {
    if (String(run.at) <= String(after)) continue;
    const well = part === 'site' ? siteWellIn(run) : ratingsWellIn(run);
    if (well) return run.at;
  }
  return null;
}

/**
 * The incident list: the recorded (backfilled) incidents, plus the ones the
 * checks prove. A recorded incident with no end closes at the first run where
 * its part passed again, so nothing stays open after a recovery.
 */
export function incidentsFor(data) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const recorded = (source.incidents || []).filter((i) => i && i.start && i.source === 'backfill');
  const kept = recorded.map((incident) => {
    const copy = { ...incident, end: incident.end || null };
    if (!copy.end) {
      const closed = firstWellRun(checks, copy.part, copy.start);
      if (closed) copy.end = closed;
    }
    return copy;
  });

  for (const incident of deriveIncidents(checks)) {
    if (!kept.some((recordedOne) => recordedOne.part === incident.part && overlaps(recordedOne, incident))) {
      kept.push(incident);
    }
  }

  return kept.sort((a, b) => String(b.start).localeCompare(String(a.start)));
}

function hourState(checksInHour) {
  if (!checksInHour.length) return 'none';
  const siteDown = checksInHour.some((c) => partOf(c) === 'site' && checkFailed(c));
  const ratings = checksInHour.filter((c) => partOf(c) !== 'site');
  const ratingsFailed = ratings.filter(checkFailed);
  const ratingsDown = ratingsFailed.length >= 2 || (ratings.length > 0 && ratingsFailed.length === ratings.length);
  if (siteDown || ratingsDown) return 'red';
  if (ratingsFailed.length || checksInHour.some(checkSlow)) return 'amber';
  return 'green';
}

const CELL_TEXT = {
  green: 'every check passed',
  amber: 'some checks failed or were slow',
  red: 'site or ratings down',
  none: 'no report',
};

/** One row per day, 24 hour cells, newest day first. */
export function gridRows(checks, now) {
  const sorted = sortChecks(checks);
  const endDay = utcDayStart(now.getTime());
  const rows = [];
  for (let i = 0; i < GRID_DAYS; i++) {
    const dayStart = endDay - i * DAY_MS;
    const cells = [];
    for (let hour = 0; hour < 24; hour++) {
      const from = dayStart + hour * HOUR_MS;
      const to = from + HOUR_MS;
      const inHour = sorted.filter((c) => {
        const t = atMs(c);
        return t >= from && t < to;
      });
      cells.push(hourState(inHour));
    }
    rows.push({ day: dayKey(dayStart), cells });
  }
  return rows;
}

function figureHtml(label, checks, from, to) {
  const made = checks.filter((c) => {
    const t = atMs(c);
    return t >= from && t <= to;
  }).length;
  const failed = checks.filter((c) => {
    const t = atMs(c);
    return t >= from && t <= to && checkFailed(c);
  }).length;

  if (!made) {
    return (
      `<div class="figure"><h2 class="figure-label">${escapeHtml(label)}</h2>` +
      `<p class="figure-value is-none">No reports yet</p>` +
      `<p class="figure-note">no checks made in this window</p></div>`
    );
  }

  return (
    `<div class="figure"><h2 class="figure-label">${escapeHtml(label)}</h2>` +
    `<p class="figure-value">${formatPercent(failed, made)}</p>` +
    `<p class="figure-note">${failed} failed of ${made.toLocaleString('en-US')} checks</p></div>`
  );
}

function gridHtml(checks, now) {
  const rows = gridRows(checks, now);
  const hours = [];
  for (let hour = 0; hour < 24; hour++) {
    const label = hour % 6 === 0 ? String(hour).padStart(2, '0') : '';
    hours.push(`<th class="grid-hour" scope="col">${label}</th>`);
  }

  const body = rows
    .map((row) => {
      const cells = row.cells
        .map((state, hour) => {
          const time = `${row.day} ${String(hour).padStart(2, '0')}:00`;
          return (
            `<td class="grid-cell" title="${escapeHtml(`${time} UTC — ${CELL_TEXT[state]}`)}">` +
            `<span class="cell cell--${state}"><span class="sr">${escapeHtml(CELL_TEXT[state])}</span></span>` +
            `</td>`
          );
        })
        .join('');
      return `<tr><th class="grid-day" scope="row">${escapeHtml(formatDay(Date.parse(`${row.day}T00:00:00Z`)))}</th>${cells}</tr>`;
    })
    .join('');

  const missing = rows.reduce((total, row) => total + row.cells.filter((s) => s === 'none').length, 0);

  return (
    `<table class="grid"><thead><tr><th class="grid-day" scope="col">Day</th>${hours.join('')}</tr></thead>` +
    `<tbody>${body}</tbody></table>` +
    `<p class="grid-note">One bar per hour, UTC. ${missing.toLocaleString('en-US')} of the last ${
      GRID_DAYS * 24
    } hours have no report.</p>`
  );
}

function incidentHtml(incident, nowMs) {
  const start = Date.parse(incident.start);
  const end = incident.end ? Date.parse(incident.end) : null;
  const ongoing = !end;
  const duration = ongoing ? `${formatDuration(nowMs - start)} so far` : formatDuration(end - start);
  const evidence = incident.evidence;

  return (
    `<li class="incident">` +
    `<p class="incident-title">${escapeHtml(incident.title || 'Incident reported')}</p>` +
    `<p class="incident-meta">${escapeHtml(partLabel(incident.part))} · started ${
      incident.approximate ? 'about ' : ''
    }${escapeHtml(formatUtc(start))} · ${ongoing ? 'ongoing' : `ended ${escapeHtml(formatUtc(end))}`} · lasted ${escapeHtml(
      duration
    )}</p>` +
    `<p class="incident-meaning">${escapeHtml(incident.meaning || '')}</p>` +
    (evidence
      ? `<p class="incident-evidence">First failure: ${escapeHtml(evidence.label)} returned ${
          evidence.status || 'no response'
        }${evidence.body ? ` · ${escapeHtml(evidence.body)}` : ''}</p>`
      : '') +
    `</li>`
  );
}

/** The whole status page body, as a string. */
export function renderStatusHtml(data, now = new Date()) {
  const source = data || {};
  const checks = sortChecks(source.checks || []);
  const nowMs = now.getTime();
  const todayStart = utcDayStart(nowMs);
  const incidents = incidentsFor(source);

  const figures = [
    figureHtml('Downtime today (UTC)', checks, todayStart, nowMs),
    figureHtml('Downtime, last 7 days', checks, todayStart - 6 * DAY_MS, nowMs),
    figureHtml('Downtime, last 30 days', checks, todayStart - 29 * DAY_MS, nowMs),
  ].join('');

  const legendItems = [
    ['green', 'Every check passed'],
    ['amber', 'Some checks failed or were slow'],
    ['red', 'Site or ratings were down'],
    ['none', 'No check was made'],
  ]
    .map(
      ([state, text]) =>
        `<span class="legend-item"><span class="cell cell--${state}" aria-hidden="true"></span>${escapeHtml(
          text
        )}</span>`
    )
    .join('');

  const list = incidents.length
    ? `<ul class="incident-list">${incidents.map((incident) => incidentHtml(incident, nowMs)).join('')}</ul>`
    : `<p class="empty">No incidents reported.</p>`;

  return (
    `<section class="figures" aria-label="Downtime">${figures}</section>` +
    `<section class="legend" aria-label="Legend">${legendItems}</section>` +
    `<section class="grid-wrap" aria-label="Checks by hour, last ${GRID_DAYS} days">${gridHtml(checks, now)}</section>` +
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
