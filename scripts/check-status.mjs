// Looks at everything the monitor covers, once, and writes three files:
//   status-data.json  the raw record, 40 days of checks, compact
//   status-page.json  the small payload the status page reads
//   status-now.json   the newest check time and the open incident, for the banner
//
// Runs from .github/workflows/status.yml with the automatic GITHUB_TOKEN only:
// no secret, no API key, no database access of its own. Nothing here retries,
// and a check that times out is recorded as failed with its reason.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  CHECKS,
  HISTORY_DAYS,
  SCHEMA,
  SITE_ORIGIN,
  WORKER_ORIGIN,
  buildPayload,
  incidentsFor,
  sortChecks,
} from './status-lib.js';

const DATA_FILE = fileURLToPath(new URL('../status-data.json', import.meta.url));
const PAGE_FILE = fileURLToPath(new URL('../status-page.json', import.meta.url));
const NOW_FILE = fileURLToPath(new URL('../status-now.json', import.meta.url));
const MENU_FILE = fileURLToPath(new URL('../menu-all.json', import.meta.url));

const TIMEOUT_MS = 10000;
const BODY_KEEP = 200;
const TREND_GAP_MS = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'hilltoppers-status-check (+https://github.com/amos-donn/hilltoppers-menu)';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const minute = () => new Date().toISOString().slice(0, 16) + 'Z';

/** The hall is in Vermont, so "today" is the school's day, not the UTC day. */
function schoolDay() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
}

function urlFor(def, day) {
  const origin = def.origin === 'site' ? SITE_ORIGIN : WORKER_ORIGIN;
  const query = def.dated ? `?date=${day}` : '';
  return `${origin}${def.path}${query}`;
}

async function fetchText(url) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    });
    const body = await response.text();
    return {
      status: response.status,
      body,
      ms: Date.now() - started,
      ok: response.status >= 200 && response.status < 300,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probe(def, day) {
  const at = minute();
  const started = Date.now();
  const url = urlFor(def, day);
  try {
    const result = await fetchText(url);
    const record = { name: def.name, at, ok: result.ok, status: result.status, ms: result.ms };
    if (!result.ok) record.body = result.body.slice(0, BODY_KEEP);
    console.log(`${def.name.padEnd(16)} ${String(result.status).padStart(3)} ${String(result.ms).padStart(5)}ms ${url}`);
    return record;
  } catch (error) {
    const ms = Date.now() - started;
    const reason = String((error && error.message) || error).slice(0, BODY_KEEP);
    console.log(`${def.name.padEnd(16)}   - ${String(ms).padStart(5)}ms ${url} (no response: ${reason})`);
    return { name: def.name, at, ok: false, status: 0, ms, body: reason };
  }
}

/** Does the saved menu file hold today, with lunch on both lines? */
async function checkMenuFresh(day) {
  const at = minute();
  const started = Date.now();
  try {
    const data = JSON.parse(await readFile(MENU_FILE, 'utf8'));
    const today = data && data.days ? data.days[day] : null;
    const ms = Date.now() - started;
    if (!today) {
      const detail = `menu-all.json has no day for ${day}`;
      console.log(`menu-fresh failed: ${detail}`);
      return { name: 'menu-fresh', at, ok: false, status: 0, ms, content: true, detail };
    }
    const lunch = today.lunch || {};
    const lines = [lunch.classicKitchen, lunch.globalFare].filter(
      (line) => Array.isArray(line) && line.length > 0
    );
    if (lines.length < 2) {
      const detail = `today's lunch (${day}) has dishes on ${lines.length} of 2 lines`;
      console.log(`menu-fresh failed: ${detail}`);
      return { name: 'menu-fresh', at, ok: false, status: 0, ms, content: true, detail };
    }
    console.log(`menu-fresh       ok ${String(ms).padStart(5)}ms ${day}, lunch on both lines`);
    return { name: 'menu-fresh', at, ok: true, status: 200, ms, detail: `${day}, lunch on both lines` };
  } catch (error) {
    const ms = Date.now() - started;
    const detail = `menu-all.json could not be read: ${String(error.message || error).slice(0, 160)}`;
    console.log(`menu-fresh failed: ${detail}`);
    return { name: 'menu-fresh', at, ok: false, status: 0, ms, content: true, detail };
  }
}

/** Do the dish scores come back, or does the page have to say "not available"? */
async function checkRatingsPresent(day) {
  const at = minute();
  const url = `${WORKER_ORIGIN}/api/dishes?scope=today&date=${day}`;
  const started = Date.now();
  try {
    const result = await fetchText(url);
    const ms = Date.now() - started;
    if (!result.ok) {
      console.log(`ratings-present  ${String(result.status).padStart(3)} ${String(ms).padStart(5)}ms ${url}`);
      return {
        name: 'ratings-present',
        at,
        ok: false,
        status: result.status,
        ms,
        body: result.body.slice(0, BODY_KEEP),
      };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      parsed = null;
    }
    const dishes = parsed && Array.isArray(parsed.dishes) ? parsed.dishes : [];
    const scored = dishes.filter((dish) => Number(dish.count) > 0 || Number(dish.average) > 0);
    if (!scored.length) {
      const detail = `${dishes.length} dishes came back, none carried a score`;
      console.log(`ratings-present failed: ${detail}`);
      return { name: 'ratings-present', at, ok: false, status: 200, ms, content: true, detail };
    }
    const detail = `${scored.length} of ${dishes.length} dishes carried a score`;
    console.log(`ratings-present  ok ${String(ms).padStart(5)}ms ${detail}`);
    return { name: 'ratings-present', at, ok: true, status: 200, ms, detail };
  } catch (error) {
    const ms = Date.now() - started;
    const reason = String((error && error.message) || error).slice(0, BODY_KEEP);
    console.log(`ratings-present    - ${String(ms).padStart(5)}ms ${url} (no response: ${reason})`);
    return { name: 'ratings-present', at, ok: false, status: 0, ms, body: reason };
  }
}

async function readData() {
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return {
      schema: SCHEMA,
      generatedAt: parsed.generatedAt || null,
      checks: Array.isArray(parsed.checks) ? parsed.checks : [],
      incidents: Array.isArray(parsed.incidents) ? parsed.incidents : [],
    };
  } catch (error) {
    console.log(`status-data.json is missing or unreadable (${error.message}); starting a new file.`);
    return { schema: SCHEMA, generatedAt: null, checks: [], incidents: [] };
  }
}

function trimHistory(checks) {
  const cutoff = Date.now() - HISTORY_DAYS * DAY_MS;
  const seen = new Set();
  const kept = [];
  for (const check of sortChecks(checks)) {
    const ms = Date.parse(check.at);
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const key = `${check.at}|${check.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(check);
  }
  return kept;
}

async function main() {
  const day = schoolDay();
  const checks = [];
  const firstPass = CHECKS.filter((c) => c.kind === 'http' && !c.second);
  const secondPass = CHECKS.filter((c) => c.kind === 'http' && c.second);

  for (const def of firstPass) checks.push(await probe(def, day));

  // The early-warning pair: the same two routes again, a few seconds later. A
  // rising time is an amber trend, which is the cheapest signal there is that
  // the database is working harder than it was.
  if (secondPass.length) {
    await sleep(TREND_GAP_MS);
    for (const def of secondPass) checks.push(await probe(def, day));
  }

  checks.push(await checkMenuFresh(day));
  checks.push(await checkRatingsPresent(day));

  const previous = await readData();
  const data = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    checks: trimHistory([...previous.checks, ...checks]),
    // Only recorded (backfilled) incidents are stored. The rest are derived from
    // the checks every time the page payload is built.
    incidents: previous.incidents.filter((incident) => incident && incident.source === 'backfill'),
  };

  const incidents = incidentsFor(data);
  const open = incidents.find((incident) => !incident.end) || null;
  const newest = data.checks[data.checks.length - 1] || null;
  const payload = buildPayload(data, new Date());

  const now = {
    lastCheckAt: newest ? newest.at : null,
    open: open
      ? { id: open.id, title: open.title, short: open.short || open.title, part: open.part, start: open.start }
      : null,
  };

  await writeFile(DATA_FILE, `${JSON.stringify(data)}\n`);
  await writeFile(PAGE_FILE, `${JSON.stringify(payload)}\n`);
  await writeFile(NOW_FILE, `${JSON.stringify(now, null, 2)}\n`);

  const failed = checks.filter((check) => check.ok === false).length;
  console.log(
    `Recorded ${checks.length} checks (${failed} failed). ${data.checks.length} kept (${HISTORY_DAYS} days). ${
      open ? `Incident open: ${open.short}` : 'No incident open.'
    }`
  );
}

main().catch((error) => {
  // A write failure should be visible in the job log. It is not retried.
  console.error(error);
  process.exitCode = 1;
});
