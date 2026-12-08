// Reads the SJA dining menu from the source site, writes the one-day
// `menu.json` fallback, and sends the menu to the Worker's D1 database.
//
// Run by .github/workflows/update-menu.yml on a short schedule, and by hand with:
//   node scripts/fetch-menu.mjs
//
// The source site has no JSON API. Each date has its own meal identifiers, so
// a date is read from its own page before its meals are fetched; asking for one
// date with another's identifiers silently returns the wrong meal.
//
// Each meal page also carries, per dish, a nutrition table, a portion size,
// allergen/diet labels, an ingredient list and the section it sits under. Those
// are read from the same downloaded HTML — no extra request.
//
// D1 is the record. `menu.json` is only today's menu, with dish ids and names,
// so the widget still shows something if the Worker or the database is down.

import fs from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { load } from "cheerio";

const MENU_URL = "https://menus.tenkites.com/eliorna/d0358";
const OUT = "menu.json";

// The menu worker. The same origin the widget reads ratings from.
const WORKER_URL =
  process.env.MENU_INGEST_URL?.replace(/\/api\/menu\/ingest\/?$/, "") ||
  "https://hilltoppers-menu-ratings.amos-donn.workers.dev";
const INGEST_URL = `${WORKER_URL}/api/menu/ingest`;

// The history from before D1 carried the menu. It is replayed once, on the
// first run that finds the database empty, so nothing that was already
// published is lost when the file stops carrying it.
const HISTORY_ARCHIVE = "scripts/archive/menu-history.json.gz";

// Future days change rarely. They are only read when the database does not
// already hold them, which costs one request to the Worker per run.
const DAYS_AHEAD = 7;
const INGEST_BATCH_DAYS = 20;

const MEALS = ["breakfast", "lunch", "dinner"];

// The source names a meal's stations differently depending on the period. The
// morning period posts under Jumpstart/Sweet Shop/Soupside rather than the
// Global Fare/Classic Kitchen used at lunch and dinner, so each widget station
// maps to whichever source sections hold that food.
export const STATION_SECTIONS = {
  globalFare: ["Global Fare", "Jumpstart"],
  classicKitchen: ["Classic Kitchen", "Sweet Shop", "Soupside"]
};

const norm = (value) => value.trim().toLowerCase().replace(/\s+/g, " ");

const uniq = (values) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];

async function fetchHtml(url) {
  const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.text();
}

export function parseBaseMeta(html) {
  const date = html.match(/k10\.settings\.menu\.date\s*=\s*'([^']+)'/)?.[1];
  const locationGuid = html.match(/k10\.settings\.menu\.location\.guid\s*=\s*'([^']+)'/)?.[1];
  if (!date || !locationGuid) {
    throw new Error("Cannot parse the menu date or location from the source page");
  }

  const $ = load(html);
  const mealIds = {};
  $(".k10-menu-selector__option").each((_, el) => {
    const name = norm($(el).text());
    const id = ($(el).attr("data-menu-identifier") || "").trim();
    if (name && id) mealIds[name] = id;
  });

  return { date, locationGuid, mealIds };
}

function buildMealUrl({ locationGuid, date, menuGuid }) {
  const url = new URL(MENU_URL);
  url.searchParams.set("cl", "true");
  url.searchParams.set("mguid", locationGuid);
  url.searchParams.set("mldate", date);
  url.searchParams.set("mlguid", menuGuid);
  url.searchParams.set("internalrequest", "true");
  return url.toString();
}

export function buildDayUrl(date) {
  const url = new URL(MENU_URL);
  url.searchParams.set("mldate", date);
  return url.toString();
}

export function extractSectionItems(html, sectionName) {
  return extractSectionDishes(html, sectionName).map((dish) => dish.name);
}

/**
 * A dish with the source's own identifier. The id is what D1 keys on, so a
 * renamed dish updates its row instead of becoming a second dish.
 */
export function extractSectionDishes(html, sectionName) {
  const $ = load(html);
  const target = norm(sectionName);
  const course = $(".k10-course.k10-course_level_1")
    .filter((_, el) => norm($(el).find(".k10-course__name_level_1").first().text()) === target)
    .first();

  if (course.length === 0) return [];

  const dishes = [];
  const seen = new Set();
  course.find(".k10-recipe.k10-recipe_menu-item").each((_, el) => {
    const $recipe = $(el);
    const name = $recipe.find(".k10-recipe__name").first().text().trim();
    if (!name) return;
    const id = ($recipe.attr("data-recipe-identifier") || "").trim() || `name-${norm(name)}`;
    if (seen.has(id)) return;
    seen.add(id);
    dishes.push({ id, name });
  });
  return dishes;
}

export function extractStationItems(html, sections) {
  return extractStationDishes(html, sections).map((dish) => dish.name);
}

export function extractStationDishes(html, sections) {
  const seen = new Set();
  const dishes = [];
  for (const section of sections) {
    for (const dish of extractSectionDishes(html, section)) {
      if (seen.has(dish.id)) continue;
      seen.add(dish.id);
      dishes.push(dish);
    }
  }
  return dishes;
}

/* ---------- per-dish details ---------- */

/**
 * The page's own id → human name map for its dietary and allergen labels, as
 * listed in its filter panel. Used to turn a dish's label ids into names.
 */
export function parseLabelNames(html) {
  const $ = load(html);
  const names = new Map();
  $("[data-label-id][data-label-name]").each((_, el) => {
    const id = String($(el).attr("data-label-id") || "").trim();
    const name = ($(el).attr("data-label-name") || "").trim();
    if (id && name && !names.has(id)) names.set(id, name);
  });
  return names;
}

// "Contains Milk or Milk Products" → "Milk"; "Suitable for Vegans" → "Vegans".
function labelNameFromTitle(title) {
  const trimmed = (title || "").replace(/^Contains\s+/i, "").replace(/^Suitable for\s+/i, "").trim();
  return trimmed.split(/\s+or\s+/i)[0].trim();
}

// Last resort: the icon file name carries the label ("AllergenIcons_color_Soypng").
function labelNameFromSrc(src) {
  const base = (src || "").split("/").pop() || "";
  const match = base.match(/AllergenIcons_color_([A-Za-z]+?)png\.png$/i)
    || base.match(/AllergenIcons_color_([A-Za-z]+?)(?:png)?\.png$/i);
  return match ? match[1] : "";
}

/**
 * The source prints one comma-separated list, wrapped in parentheses for the
 * sub-ingredients of each component. Commas inside those brackets stay with
 * their component, so a split here yields whole ingredients rather than
 * fragments like "Tomato Paste)". Empty entries are dropped.
 */
export function splitIngredients(text) {
  const raw = String(text || "")
    .replace(/^\s*ingredients?\s*:/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return [];

  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of raw) {
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth = Math.max(0, depth - 1);

    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);

  return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * Every dish on a meal page, with the nutrition table, portion text, label ids,
 * ingredient list and the section it is listed under. Nutrition rows come
 * through as [label, value, percentOfDailyValue] triples, in page order.
 */
export function extractRecipeDetails(html) {
  const $ = load(html);
  const knownLabels = parseLabelNames(html);
  const dishes = [];

  $(".k10-course.k10-course_level_1").each((_, courseEl) => {
    const $course = $(courseEl);
    const section = $course.find(".k10-course__name_level_1").first().text().trim();

    $course.find(".k10-recipe.k10-recipe_menu-item").each((__, recipeEl) => {
      const $recipe = $(recipeEl);
      const name = $recipe.find(".k10-recipe__name").first().text().trim();
      if (!name) return;

      const id = ($recipe.attr("data-recipe-identifier") || "").trim() || `name-${norm(name)}`;
      const portion = $recipe.find(".k10-popover__recipe-portion-size").first().text().trim();

      const ingredients = splitIngredients(
        $recipe.find(".k10-popover__ingredients").first().text()
      );

      const nutrients = [];
      $recipe.find(".k10-popover__nutrients-table__tr").each((___, rowEl) => {
        const cells = $(rowEl).find("td");
        if (cells.length < 2) return;
        const label = $(cells[0]).text().trim();
        const value = $(cells[1]).text().trim();
        const percent = cells.length > 2 ? $(cells[2]).text().trim() : "";
        if (!label) return;
        nutrients.push([label, value, percent]);
      });

      const ids = ($recipe.attr("data-labels") || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

      const labels = [];
      $recipe.find(".k10-recipe__label img").each((index, imgEl) => {
        const labelId = ids[index] || "";
        const labelName =
          (labelId && knownLabels.get(labelId))
          || labelNameFromTitle($(imgEl).attr("title"))
          || labelNameFromSrc($(imgEl).attr("src"));
        if (!labelName) return;
        if (labels.some((entry) => entry[1].toLowerCase() === labelName.toLowerCase())) return;
        labels.push([labelId, labelName]);
      });

      dishes.push({ id, name, section, portion, nutrients, labels, ingredients });
    });
  });

  return dishes;
}

/** A dish id → detail map for one page, keeping the entry that has nutrition. */
export function collectRecipeDetails(html) {
  const map = new Map();
  for (const dish of extractRecipeDetails(html)) {
    const existing = map.get(dish.id);
    if (!existing || (!existing.nutrients.length && dish.nutrients.length)) {
      map.set(dish.id, dish);
    }
  }
  return map;
}

function emptyMeals() {
  return {
    breakfast: { classicKitchen: [], globalFare: [] },
    lunch: { classicKitchen: [], globalFare: [] },
    dinner: { classicKitchen: [], globalFare: [] }
  };
}

function countItems(meals) {
  return MEALS.reduce(
    (total, meal) => total + meals[meal].classicKitchen.length + meals[meal].globalFare.length,
    0
  );
}

export function addDays(date, days) {
  const parsed = new Date(`${date}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** The meals for one date, or null when the source has nothing for it. */
async function fetchMealsForDate(date, locationGuid, knownMeta) {
  const meta = knownMeta ?? parseBaseMeta(await fetchHtml(buildDayUrl(date)));

  // Past the last planned day the site ignores mldate and serves today, which
  // would otherwise be filed under the future date as if it were real.
  if (meta.date !== date) return null;

  const meals = emptyMeals();
  const details = new Map();
  for (const meal of MEALS) {
    const menuGuid = meta.mealIds[meal];
    if (!menuGuid) continue;
    const html = await fetchHtml(buildMealUrl({ locationGuid, date, menuGuid }));
    meals[meal] = {
      globalFare: extractStationDishes(html, STATION_SECTIONS.globalFare),
      classicKitchen: extractStationDishes(html, STATION_SECTIONS.classicKitchen)
    };
    for (const [id, dish] of collectRecipeDetails(html)) {
      if (!details.has(id)) details.set(id, dish);
    }
  }

  return countItems(meals) > 0 ? { date, meals, details } : null;
}

/**
 * The one-day fallback file: today's menu, with dish ids and names, in order.
 * No nutrition, no history — that lives in D1.
 */
export function buildFallbackFile({ date, meals, updatedAt }) {
  const day = {};
  for (const meal of MEALS) {
    const entry = meals[meal];
    if (!entry) continue;
    day[meal] = {
      globalFare: entry.globalFare.map((dish) => ({ id: dish.id, name: dish.name })),
      classicKitchen: entry.classicKitchen.map((dish) => ({ id: dish.id, name: dish.name }))
    };
  }
  return {
    updatedAt,
    source: "menus.tenkites.com",
    menuDate: date,
    days: { [date]: day }
  };
}

/**
 * The body the Worker stores: dishes once, then each day's ordered dish ids.
 * A station list may hold dish objects (a fresh read) or ids (the replayed
 * history), so both shapes go through the same id extraction.
 */
export function buildIngestPayload(days, details) {
  const toId = (item) => (typeof item === "string" ? item : item?.id) || null;
  const payloadDays = days.map((day) => {
    const meals = {};
    for (const meal of MEALS) {
      const entry = day.meals?.[meal];
      if (!entry) continue;
      meals[meal] = {
        globalFare: entry.globalFare.map(toId).filter(Boolean),
        classicKitchen: entry.classicKitchen.map(toId).filter(Boolean)
      };
    }
    return { date: day.date, meals };
  });

  const dishes = [];
  for (const [id, dish] of details) {
    dishes.push({
      id,
      name: dish.name,
      section: dish.section || null,
      portion: dish.portion || null,
      nutrients: dish.nutrients || [],
      labels: dish.labels || [],
      ingredients: dish.ingredients || []
    });
  }

  return { dishes, days: payloadDays };
}

/** The old file's shape, turned into the ingest body. */
export function historyToIngestPayload(history) {
  const days = [];
  const details = new Map();
  const daysEntries = Object.keys(history?.days || {}).sort();

  for (const date of daysEntries) {
    const source = history.days[date];
    const meals = {};
    for (const meal of MEALS) {
      const entry = source?.[meal];
      if (!entry) continue;
      const stations = {};
      for (const station of ["globalFare", "classicKitchen"]) {
        const items = Array.isArray(entry[station]) ? entry[station] : [];
        stations[station] = [];
        for (const item of items) {
          const name = typeof item === "string" ? item : item?.name;
          if (!name) continue;
          // The old file never stored the source's dish id, so a stable id is
          // derived from the only identity it had: the name.
          const id = `legacy-${norm(name).replace(/[^a-z0-9]+/g, "-")}`;
          stations[station].push(id);
          if (details.has(id)) continue;
          const known = history.dishes?.[name] || {};
          details.set(id, {
            id,
            name,
            section: known.section || null,
            portion: known.portion || null,
            nutrients: known.nutrients || [],
            labels: known.labels || [],
            ingredients: known.ingredients || []
          });
        }
      }
      meals[meal] = stations;
    }
    if (Object.keys(meals).length) days.push({ date, meals });
  }

  return buildIngestPayload(days, details);
}

async function readHistoryArchive() {
  try {
    const raw = await fs.readFile(HISTORY_ARCHIVE);
    return JSON.parse(gunzipSync(raw).toString("utf8"));
  } catch {
    return null;
  }
}

async function readExisting() {
  try {
    return JSON.parse(await fs.readFile(OUT, "utf8"));
  } catch {
    return null;
  }
}

/* ---------- worker ---------- */

async function workerFetch(path, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await fetch(`${WORKER_URL}${path}`, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The dates D1 already holds, or null when the Worker cannot be reached. */
async function fetchKnownDates() {
  try {
    const response = await workerFetch("/api/menu/days");
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.days) ? data.days : null;
  } catch {
    return null;
  }
}

async function ingest(body, token) {
  const response = await workerFetch("/api/menu/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Token": token },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`ingest HTTP ${response.status} ${text.slice(0, 120)}`);
  }
  return response.json();
}

async function pushToWorker(days, details, token, known) {
  // First run against an empty database: replay the history that was in the
  // old file before today's menu is written, so the dates the widget could
  // already browse stay available.
  if (known && known.length === 0) {
    const history = await readHistoryArchive();
    if (!history) return;
    const payload = historyToIngestPayload(history);
    const batches = [];
    for (let index = 0; index < payload.days.length; index += INGEST_BATCH_DAYS) {
      batches.push(payload.days.slice(index, index + INGEST_BATCH_DAYS));
    }
    for (const batch of batches) {
      const ids = new Set(batch.flatMap((day) => Object.values(day.meals).flatMap((s) => Object.values(s).flat())));
      const dishes = payload.dishes.filter((dish) => ids.has(dish.id));
      const resultBatch = await ingest({ days: batch, dishes }, token);
      console.log(`D1 backfill: ${resultBatch.days} day(s), ${resultBatch.dishes} dish(es)`);
    }
  }

  const today = buildIngestPayload(days, details);
  const result = await ingest(today, token);
  console.log(`D1 ingest: ${result.days} day(s), ${result.dishes} dish(es)`);
}

async function main() {
  const baseHtml = await fetchHtml(MENU_URL);
  const baseMeta = parseBaseMeta(baseHtml);
  const { date, locationGuid } = baseMeta;

  const today = await fetchMealsForDate(date, locationGuid, baseMeta);
  if (!today) {
    // Never overwrite a good file with an empty read; a transient parse
    // failure would otherwise wipe the menu everyone is looking at.
    console.log("Nothing parsed for today. Leaving menu.json untouched.");
    return;
  }

  const known = await fetchKnownDates();
  const days = [today];
  const details = new Map(today.details);

  // Only read a future day the database does not already hold. When the Worker
  // cannot be reached, only today is read, so the source is not hammered.
  if (known) {
    for (let offset = 1; offset <= DAYS_AHEAD; offset += 1) {
      const target = addDays(date, offset);
      if (known.includes(target)) continue;
      const day = await fetchMealsForDate(target, locationGuid);
      if (!day) continue;
      days.push(day);
      for (const [id, dish] of day.details) if (!details.has(id)) details.set(id, dish);
    }
  }

  const file = buildFallbackFile({ date, meals: today.meals, updatedAt: new Date().toISOString() });
  const existing = await readExisting();
  if (JSON.stringify(existing) !== JSON.stringify(file)) {
    await fs.writeFile(OUT, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    console.log(`menu.json updated (${countItems(today.meals)} dishes, one day, ${JSON.stringify(file).length} bytes)`);
  } else {
    console.log("menu.json unchanged.");
  }

  const token = process.env.MENU_INGEST_TOKEN;
  if (!token) {
    console.log("MENU_INGEST_TOKEN is not set: skipped the D1 ingest.");
    return;
  }
  try {
    await pushToWorker(days, details, token, known);
  } catch (error) {
    // The file is already written, so the widget keeps working; the next run
    // tries the database again.
    console.error("D1 ingest failed:", error.message);
  }
}

// Only run when invoked directly, so the helpers stay importable for tests.
if (process.argv[1] && process.argv[1].endsWith("fetch-menu.mjs")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
