// Reads the SJA dining menu from the source site and writes menu.json.
//
// Run by .github/workflows/update-menu.yml on a short schedule, and by hand with:
//   node scripts/fetch-menu.mjs
//
// The source site has no JSON API. Each date has its own meal identifiers, so
// a date is read from its own page before its meals are fetched; asking for one
// date with another's identifiers silently returns the wrong meal.
//
// Each meal page also carries, per dish, a nutrition table, a portion size,
// allergen/diet labels and the section it sits under. Those are read from the
// same downloaded HTML — no extra request.

import fs from "node:fs/promises";
import { load } from "cheerio";

const MENU_URL = "https://menus.tenkites.com/eliorna/d0358";
const OUT = "menu.json";

// Today is re-read on every run. The days after it change rarely and cost four
// requests each, so they are only re-read a few times a day.
const DAYS_AHEAD = 7;
const FUTURE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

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
  const $ = load(html);
  const target = norm(sectionName);
  const course = $(".k10-course.k10-course_level_1")
    .filter((_, el) => norm($(el).find(".k10-course__name_level_1").first().text()) === target)
    .first();

  if (course.length === 0) return [];
  return uniq(course.find(".k10-recipe__name").map((_, el) => $(el).text()).get());
}

export function extractStationItems(html, sections) {
  const seen = new Set();
  const items = [];
  for (const section of sections) {
    for (const item of extractSectionItems(html, section)) {
      if (seen.has(item)) continue;
      seen.add(item);
      items.push(item);
    }
  }
  return items;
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
        const id = ids[index] || "";
        const name =
          (id && knownLabels.get(id))
          || labelNameFromTitle($(imgEl).attr("title"))
          || labelNameFromSrc($(imgEl).attr("src"));
        if (!name) return;
        if (labels.some((entry) => entry[1].toLowerCase() === name.toLowerCase())) return;
        labels.push([id, name]);
      });

      dishes.push({ name, section, portion, nutrients, labels, ingredients });
    });
  });

  return dishes;
}

/** A name → detail map for one page, keeping the entry that has nutrition. */
export function collectRecipeDetails(html) {
  const map = new Map();
  for (const dish of extractRecipeDetails(html)) {
    const existing = map.get(dish.name);
    if (!existing || (!existing.nutrients.length && dish.nutrients.length)) {
      map.set(dish.name, dish);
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

function dayDishNames(day) {
  const names = [];
  for (const meal of MEALS) {
    for (const station of ["globalFare", "classicKitchen"]) {
      for (const name of day[meal]?.[station] || []) names.push(name);
    }
  }
  return names;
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
      globalFare: extractStationItems(html, STATION_SECTIONS.globalFare),
      classicKitchen: extractStationItems(html, STATION_SECTIONS.classicKitchen)
    };
    for (const [name, dish] of collectRecipeDetails(html)) {
      if (!details.has(name)) details.set(name, dish);
    }
  }

  return countItems(meals) > 0 ? { meals, details } : null;
}

export function addDays(date, days) {
  const parsed = new Date(`${date}T12:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

async function readExisting() {
  try {
    return JSON.parse(await fs.readFile(OUT, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Drops detail entries no day mentions, so the file only carries the dishes it
 * can actually show. Entries are keyed by the dish name the arrays use.
 */
export function pruneDishes(details, days) {
  const used = new Set();
  for (const day of Object.values(days)) {
    for (const name of dayDishNames(day)) used.add(name);
  }
  const kept = {};
  for (const name of Object.keys(details).sort()) {
    if (used.has(name)) kept[name] = details[name];
  }
  return kept;
}

export function buildPayload({ date, todayMeals, days, dishes, refreshFuture, daysUpdatedAt }) {
  const orderedDays = {};
  for (const key of Object.keys(days).sort()) orderedDays[key] = days[key];

  const payload = {
    updatedAt: new Date().toISOString(),
    source: "menus.tenkites.com",
    // menuDate and menus describe today; older clients read only these two.
    menuDate: date,
    menus: todayMeals,
    daysUpdatedAt: refreshFuture ? new Date().toISOString() : daysUpdatedAt,
    days: orderedDays
  };
  // New field: per-dish nutrition, portion, labels and section. Older clients
  // and the Worker ignore it, so the shape above is unchanged.
  if (dishes) payload.dishes = dishes;
  return payload;
}

async function main() {
  const baseHtml = await fetchHtml(MENU_URL);
  const baseMeta = parseBaseMeta(baseHtml);
  const { date, locationGuid } = baseMeta;

  const existing = await readExisting();
  const previousDays =
    existing?.days && typeof existing.days === "object" ? existing.days : {};
  const previousDishes =
    existing?.dishes && typeof existing.dishes === "object" ? existing.dishes : {};
  const futureAge = existing?.daysUpdatedAt
    ? Date.now() - Date.parse(existing.daysUpdatedAt)
    : Number.POSITIVE_INFINITY;
  const refreshFuture = !(futureAge < FUTURE_MAX_AGE_MS);

  const today = await fetchMealsForDate(date, locationGuid, baseMeta);
  if (!today) {
    // Never overwrite a good file with an empty read; a transient parse
    // failure would otherwise wipe the menu everyone is looking at.
    console.log("Nothing parsed for today. Leaving menu.json untouched.");
    return;
  }
  const todayMeals = today.meals;

  // Carry the details already known forward, then layer the freshly read ones
  // on top, so earlier days keep the nutrition they were published with.
  const details = new Map(Object.entries(previousDishes));
  for (const [name, dish] of today.details) details.set(name, dish);

  // Keep every day already known, then layer the freshly read ones on top, so
  // history is not dropped as the fetch window slides forward.
  const days = { ...previousDays, [date]: todayMeals };
  for (let offset = 1; offset <= DAYS_AHEAD; offset += 1) {
    if (!refreshFuture) continue;
    const target = addDays(date, offset);
    const day = await fetchMealsForDate(target, locationGuid);
    if (!day) continue;
    days[target] = day.meals;
    for (const [name, dish] of day.details) {
      if (!details.has(name)) details.set(name, dish);
    }
  }

  const dishMap = {};
  for (const [name, dish] of details) dishMap[name] = dish;
  const dishes = pruneDishes(dishMap, days);

  // Only write when the menu itself changed, so an idle run makes no commit and
  // the widget can tell from updatedAt whether anything new actually arrived.
  if (JSON.stringify(days) === JSON.stringify(previousDays)
    && JSON.stringify(dishes) === JSON.stringify(previousDishes)) {
    console.log("Menu unchanged. Leaving menu.json untouched.");
    return;
  }

  const payload = buildPayload({
    date,
    todayMeals,
    days,
    dishes,
    refreshFuture,
    daysUpdatedAt: existing?.daysUpdatedAt
  });
  await fs.writeFile(OUT, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(
    `menu.json updated (${Object.keys(payload.days).length} days, ${
      Object.keys(dishes).length
    } dishes with details, future ${refreshFuture ? "refreshed" : "carried over"})`
  );
}

// Only run when invoked directly, so the helpers stay importable for tests.
if (process.argv[1] && process.argv[1].endsWith("fetch-menu.mjs")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
