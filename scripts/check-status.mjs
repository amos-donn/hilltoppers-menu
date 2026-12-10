// Looks at everything the monitor covers, once, and writes three files:
//   status-data.json  the raw record, 40 days of checks, compact
//   status-page.json  the small payload the status page reads
//   status-now.json   the newest check time and the open incident per page
//
// Runs from .github/workflows/status.yml with the automatic GITHUB_TOKEN only:
// no secret, no API key, no database access of its own. The checks themselves
// live in scripts/status-lib.js, the same list the Worker's tick runs, so the
// two can never disagree about what is being watched. Nothing here retries, and
// a failed check is looked at once more before it is recorded.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  CONFIRM_MS,
  HISTORY_DAYS,
  SCHEMA,
  buildPayload,
  incidentsFor,
  runChecks,
  sortChecks,
} from './status-lib.js';

const DATA_FILE = fileURLToPath(new URL('../status-data.json', import.meta.url));
const PAGE_FILE = fileURLToPath(new URL('../status-page.json', import.meta.url));
const NOW_FILE = fileURLToPath(new URL('../status-now.json', import.meta.url));

const DAY_MS = 24 * 60 * 60 * 1000;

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
  const { checks, day } = await runChecks({ now: Date.now(), confirmGapMs: CONFIRM_MS });

  for (const check of checks) {
    const verdict = check.ok ? 'ok' : check.confirmed === false ? 'once' : 'FAIL';
    console.log(`${check.name.padEnd(18)} ${verdict.padEnd(4)} ${String(check.status).padStart(3)} ${String(check.ms).padStart(5)}ms ${check.detail || ''}`);
  }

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
    openPages: payload.openPages || {},
  };

  await writeFile(DATA_FILE, `${JSON.stringify(data)}\n`);
  await writeFile(PAGE_FILE, `${JSON.stringify(payload)}\n`);
  await writeFile(NOW_FILE, `${JSON.stringify(now, null, 2)}\n`);

  const failed = checks.filter((check) => check.ok === false).length;
  console.log(
    `Checked ${checks.length} things for ${day} (${failed} failed). ${data.checks.length} kept (${HISTORY_DAYS} days). ${
      open ? `Incident open: ${open.short}` : 'No incident open.'
    } ${payload.notes.runRows} rows read.`
  );
}

main().catch((error) => {
  // A write failure should be visible in the job log. It is not retried.
  console.error(error);
  process.exitCode = 1;
});
