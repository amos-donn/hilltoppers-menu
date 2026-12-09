// Builds `menu-all.json` (and its gzip) for GitHub Pages: every menu day the
// repo has, with each dish's detail.
//
// The menu must not need the database. This file is the menu: the pages read it
// directly, so a refused D1 read cannot blank them. D1 keeps only the rows
// people write (votes, side scores, dish ratings).
//
// Sources, in this order:
//   1. `scripts/archive/menu-history.json.gz` — the old full menu file, 82 days.
//   2. `menu.json` — today's menu, written by fetch-menu.mjs. It wins for its
//      own day and for any dish it carries, so the newest data is never lost.
//
// Safe to run every day: days are keyed by date (no duplicates), the newest
// source wins, and the output is sorted by date. Nothing here reads a secret,
// a token or an account: both inputs are plain files in the repo.
//
// Run it with:
//   node scripts/build-menu-static.mjs

import fs from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ARCHIVE = path.join(HERE, "archive", "menu-history.json.gz");
const TODAY = path.join(ROOT, "menu.json");
const OUT = path.join(ROOT, "menu-all.json");
const OUT_GZ = path.join(ROOT, "menu-all.json.gz");

const MEALS = ["breakfast", "lunch", "dinner"];
const STATIONS = ["classicKitchen", "globalFare"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const nameOf = (item) =>
  typeof item === "string"
    ? item.trim()
    : item && typeof item === "object" && typeof item.name === "string"
      ? item.name.trim()
      : "";

/** One meal's two serving lines as plain names, in source order, no repeats. */
function normalizeMeals(meals) {
  const out = {};
  if (!meals || typeof meals !== "object") return out;
  for (const meal of MEALS) {
    const entry = meals[meal];
    if (!entry || typeof entry !== "object") continue;
    const stations = {};
    for (const station of STATIONS) {
      if (!Array.isArray(entry[station])) continue;
      const seen = new Set();
      const names = [];
      for (const item of entry[station]) {
        const name = nameOf(item);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
      stations[station] = names;
    }
    if (Object.keys(stations).length) out[meal] = stations;
  }
  return out;
}

/** A dish record with every field the pages can show. */
function normalizeDish(name, raw) {
  const record = raw && typeof raw === "object" ? raw : {};
  const dish = { name };
  if (typeof record.id === "string" && record.id) dish.id = record.id;
  dish.section = typeof record.section === "string" ? record.section : null;
  dish.portion = typeof record.portion === "string" ? record.portion : null;
  dish.nutrients = Array.isArray(record.nutrients) ? record.nutrients : [];
  dish.labels = Array.isArray(record.labels) ? record.labels : [];
  dish.ingredients = Array.isArray(record.ingredients) ? record.ingredients : [];
  return dish;
}

function dayCount(meals) {
  return Object.values(meals).reduce(
    (total, stations) => total + STATIONS.reduce((sum, key) => sum + (stations[key]?.length || 0), 0),
    0
  );
}

async function readJson(file, gunzip = false) {
  try {
    const raw = await fs.readFile(file);
    return JSON.parse((gunzip ? gunzipSync(raw) : raw).toString("utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** The one file every menu page reads. Also returned so a test can use it. */
export function buildMenuAll({ archive = null, today = null, updatedAt = null } = {}) {
  const days = new Map();
  const dishes = new Map();

  const add = (source) => {
    if (!source || typeof source !== "object") return;
    const sourceDays = source.days && typeof source.days === "object" ? source.days : {};
    for (const [date, meals] of Object.entries(sourceDays)) {
      if (!DATE_RE.test(date)) continue;
      const normalized = normalizeMeals(meals);
      if (!dayCount(normalized)) continue;
      // Keyed by date, so a later source replaces an earlier one: newest wins
      // and no day can appear twice.
      days.set(date, normalized);
    }
    const sourceDishes = source.dishes && typeof source.dishes === "object" ? source.dishes : {};
    for (const [name, raw] of Object.entries(sourceDishes)) {
      if (!name.trim()) continue;
      dishes.set(name, normalizeDish(name, raw));
    }
  };

  add(archive);
  add(today);

  const dates = [...days.keys()].sort();
  const sortedDays = {};
  for (const date of dates) sortedDays[date] = days.get(date);

  const sortedDishes = {};
  for (const name of [...dishes.keys()].sort()) sortedDishes[name] = dishes.get(name);

  const file = {
    updatedAt:
      updatedAt ||
      (today && today.updatedAt) ||
      (archive && archive.updatedAt) ||
      null,
    source: (today && today.source) || (archive && archive.source) || "menus.tenkites.com",
    menuDates: dates,
    days: sortedDays,
    dishes: sortedDishes
  };

  return { file, dates, dishes: sortedDishes };
}

async function main() {
  const archive = await readJson(ARCHIVE, true);
  if (!archive) throw new Error(`Cannot read ${path.relative(ROOT, ARCHIVE)}`);
  const today = await readJson(TODAY);

  const { file, dates, dishes } = buildMenuAll({ archive, today });
  if (!dates.length) throw new Error("No menu days found; refusing to write an empty file.");

  const json = `${JSON.stringify(file)}\n`;
  const buffer = Buffer.from(json, "utf8");
  const gzipped = gzipSync(buffer, { level: 9 });

  await fs.writeFile(OUT, buffer);
  await fs.writeFile(OUT_GZ, gzipped);

  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
  console.log(
    `menu-all.json: ${dates.length} days (${dates[0]} to ${dates[dates.length - 1]}), ` +
      `${Object.keys(dishes).length} dishes, ${kb(buffer.length)} raw, ${kb(gzipped.length)} gzipped`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
