// Replays the menu history that was in the old 559 KB menu.json into D1.
//
// The old file carried 82 days of menus and every dish's nutrition. Before the
// file was cut down to one day, its content was saved to
// scripts/archive/menu-history.json.gz. This script sends that archive to the
// Worker so the dates the widget could already browse stay available.
//
// The scheduled scraper does this by itself the first time it finds the
// database empty, so running this by hand is only needed if that did not
// happen. Safe to run more than once: days are replaced and dishes are upserted
// by id.
//
//   MENU_INGEST_TOKEN=... node scripts/backfill-menu.mjs
//   node scripts/backfill-menu.mjs --dry-run     # report only, no writes
//
// The token is read from the environment; it is never written to a file and
// never printed.

import fs from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { historyToIngestPayload } from "./fetch-menu.mjs";

const ARCHIVE = "scripts/archive/menu-history.json.gz";
const WORKER_URL =
  process.env.MENU_INGEST_URL?.replace(/\/api\/menu\/ingest\/?$/, "") ||
  "https://hilltoppers-menu-ratings.amos-donn.workers.dev";
const BATCH_DAYS = 20;

async function archive() {
  const raw = await fs.readFile(ARCHIVE);
  return JSON.parse(gunzipSync(raw).toString("utf8"));
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const token = process.env.MENU_INGEST_TOKEN;
  if (!token && !dryRun) {
    console.error("MENU_INGEST_TOKEN is not set. Nothing was sent.");
    process.exit(1);
  }

  const history = await archive();
  const payload = historyToIngestPayload(history);
  console.log(
    `Archive: ${payload.days.length} day(s), ${payload.dishes.length} dish(es), ` +
      `${payload.days[0]?.date} to ${payload.days[payload.days.length - 1]?.date}`
  );
  if (dryRun) return;

  let days = 0;
  let dishes = 0;
  for (let index = 0; index < payload.days.length; index += BATCH_DAYS) {
    const batch = payload.days.slice(index, index + BATCH_DAYS);
    const ids = new Set(
      batch.flatMap((day) => Object.values(day.meals).flatMap((stations) => Object.values(stations).flat()))
    );
    const response = await fetch(`${WORKER_URL}/api/menu/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": token },
      body: JSON.stringify({ days: batch, dishes: payload.dishes.filter((dish) => ids.has(dish.id)) })
    });
    if (!response.ok) {
      console.error(`Ingest failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      process.exit(1);
    }
    const result = await response.json();
    days += result.days;
    dishes += result.dishes;
    console.log(`  sent ${result.days} day(s), ${result.dishes} dish(es)`);
  }

  const stats = await (await fetch(`${WORKER_URL}/api/menu/stats`)).json();
  console.log(`Done. Sent ${days} day(s) and ${dishes} dish(es).`);
  console.log(`D1 now holds ${stats.days} day(s) and ${stats.dishes} dish(es).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
