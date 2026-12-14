// Writes `menu-build.json`: when the menu build last ran, in UTC.
//
// The build writes `menu-all.json` only when the menu changed, so that file's
// `updatedAt` is the data's time, not the build's. On 14 December 2026 the
// nightly build ran, found byte-identical data, committed nothing, and the
// status check called a healthy build stale ("the file was written 25 hours
// ago"). This file is written by every run instead, whether or not the menu
// changed, and the check reads it.
//
// A commit on every run would be 288 a day, each one a Pages build, so a run
// with no menu change commits the stamp only when the committed one is older
// than `STAMP_EVERY_MS`. A run that does change the menu always stamps, so the
// commit that carries the menu carries the time it was built.
//
// Run it with:
//   node scripts/menu-build-stamp.mjs [--data-changed=yes]

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const STAMP = path.join(ROOT, "menu-build.json");
const MENU = path.join(ROOT, "menu-all.json");

/** How often a run with no menu change still writes and commits the stamp. */
export const STAMP_EVERY_MS = 3 * 60 * 60 * 1000;

/** True when this run should write (and so commit) the stamp. */
export function stampDue({ previousMs, nowMs, dataChanged }) {
  if (dataChanged) return true;
  if (!Number.isFinite(previousMs)) return true;
  return nowMs - previousMs > STAMP_EVERY_MS;
}

/** The stamp for one run: the UTC time, which run wrote it, and the data's time. */
export function stampFor({ nowMs, runId = null, dataUpdatedAt = null }) {
  return {
    builtAt: new Date(nowMs).toISOString(),
    runId: runId === null || runId === undefined || runId === "" ? null : String(runId),
    dataUpdatedAt: typeof dataUpdatedAt === "string" ? dataUpdatedAt : null,
  };
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const flag = process.argv.find((arg) => arg.startsWith("--data-changed="));
  const dataChanged = Boolean(flag && /=(yes|true|1)$/i.test(flag));
  const nowMs = Date.now();

  const previous = await readJson(STAMP);
  const previousMs = Date.parse(String((previous && previous.builtAt) || ""));
  if (!stampDue({ previousMs, nowMs, dataChanged })) {
    const minutes = Math.round((nowMs - previousMs) / 60000);
    console.log(`menu-build.json: kept, the last stamp is ${minutes} minutes old`);
    return;
  }

  const menu = await readJson(MENU);
  const stamp = stampFor({
    nowMs,
    runId: process.env.GITHUB_RUN_ID || null,
    dataUpdatedAt: menu && typeof menu.updatedAt === "string" ? menu.updatedAt : null,
  });
  await writeFile(STAMP, `${JSON.stringify(stamp, null, 2)}\n`);
  console.log(`menu-build.json: built at ${stamp.builtAt}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
