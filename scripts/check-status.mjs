// Makes the six status checks, appends them to status-data.json, rebuilds the
// incidents from them, and writes the small status-now.json the banner reads.
// Runs from .github/workflows/status.yml with the automatic GITHUB_TOKEN only:
// it needs no secret, no API key and no database access of its own.
//
// A failed check is recorded, not thrown: every request is wrapped, so one dead
// route never stops the run. Nothing here retries.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CHECKS, HISTORY_DAYS, SITE_ORIGIN, WORKER_ORIGIN, incidentsFor, sortChecks } from './status-lib.js';

const DATA_FILE = fileURLToPath(new URL('../status-data.json', import.meta.url));
const NOW_FILE = fileURLToPath(new URL('../status-now.json', import.meta.url));

const TIMEOUT_MS = 10000;
const BODY_KEEP = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'hilltoppers-status-check (+https://github.com/amos-donn/hilltoppers-menu)';

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function urlFor(def, day) {
  const origin = def.origin === 'site' ? SITE_ORIGIN : WORKER_ORIGIN;
  const query = def.dated ? `?date=${day}` : '';
  return `${origin}${def.path}${query}`;
}

async function probe(url) {
  const at = new Date().toISOString().slice(0, 16) + 'Z';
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
    const ms = Date.now() - started;
    const ok = response.status >= 200 && response.status < 300;
    const record = { at, status: response.status, ms };
    if (!ok) record.body = body.slice(0, BODY_KEEP);
    return record;
  } catch (error) {
    return {
      at,
      status: 0,
      ms: Date.now() - started,
      body: String((error && error.message) || error).slice(0, BODY_KEEP),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readData() {
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return {
      schema: 1,
      generatedAt: parsed.generatedAt || null,
      checks: Array.isArray(parsed.checks) ? parsed.checks : [],
      incidents: Array.isArray(parsed.incidents) ? parsed.incidents : [],
    };
  } catch (error) {
    console.log(`status-data.json is missing or unreadable (${error.message}); starting a new file.`);
    return { schema: 1, generatedAt: null, checks: [], incidents: [] };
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
  const day = todayUtc();
  const fresh = [];

  for (const def of CHECKS) {
    const url = urlFor(def, day);
    const result = await probe(url);
    fresh.push({ name: def.name, ...result });
    console.log(`${def.name.padEnd(16)} ${String(result.status).padStart(3)} ${String(result.ms).padStart(5)}ms ${url}`);
  }

  const previous = await readData();
  const data = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    checks: trimHistory([...previous.checks, ...fresh]),
    // Only the recorded (backfilled) incidents are stored. The rest are derived
    // from the checks every time the page or this script reads the file.
    incidents: previous.incidents.filter((incident) => incident && incident.source === 'backfill'),
  };

  const incidents = incidentsFor(data);
  const open = incidents.find((incident) => !incident.end) || null;
  const newest = data.checks[data.checks.length - 1] || null;

  const now = {
    lastCheckAt: newest ? newest.at : null,
    open: open
      ? { id: open.id, title: open.title, short: open.short || open.title, part: open.part, start: open.start }
      : null,
  };

  await writeFile(DATA_FILE, `${JSON.stringify(data, null, 2)}\n`);
  await writeFile(NOW_FILE, `${JSON.stringify(now, null, 2)}\n`);

  console.log(
    `Recorded ${fresh.length} checks. ${data.checks.length} kept (${HISTORY_DAYS} days). ${
      open ? `Incident open: ${open.short}` : 'No incident open.'
    }`
  );
}

main().catch((error) => {
  // A write failure should be visible in the job log. It is not retried.
  console.error(error);
  process.exitCode = 1;
});
