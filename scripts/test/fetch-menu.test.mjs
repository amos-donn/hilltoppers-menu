import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import {
  addDays,
  buildDayUrl,
  buildFallbackFile,
  buildIngestPayload,
  extractSectionDishes,
  extractSectionItems,
  extractStationDishes,
  extractStationItems,
  historyToIngestPayload,
  parseBaseMeta,
  STATION_SECTIONS
} from "../fetch-menu.mjs";

const fixture = (name) =>
  gunzipSync(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))).toString("utf8");

const basePage = fixture("base-page.html.gz");
const mealPage = fixture("meal-page.html.gz");
const breakfastPage = fixture("breakfast-page.html.gz");

test("reads the date, location and meal identifiers from the source page", () => {
  const meta = parseBaseMeta(basePage);
  assert.match(meta.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(meta.locationGuid.length > 0);
  assert.deepEqual(Object.keys(meta.mealIds).sort(), ["breakfast", "dinner", "lunch"]);
  for (const id of Object.values(meta.mealIds)) assert.ok(id.length > 0);
});

test("fails loudly when the page is not the menu page", () => {
  assert.throws(() => parseBaseMeta("<html><body>nope</body></html>"), /Cannot parse/);
});

test("extracts a section by name, trimmed, de-duplicated and in page order", () => {
  const globalFare = extractSectionItems(mealPage, "Global Fare");
  assert.ok(globalFare.length > 0);
  assert.ok(globalFare.every((item) => item === item.trim()));
  assert.equal(new Set(globalFare).size, globalFare.length, "no duplicates");
  assert.ok(globalFare.every((item) => !/\n|\t/.test(item)), "no stray whitespace");
});

test("section matching ignores case and extra spacing", () => {
  assert.deepEqual(
    extractSectionItems(mealPage, "  global   fare "),
    extractSectionItems(mealPage, "Global Fare")
  );
});

test("an absent section yields an empty list rather than throwing", () => {
  assert.deepEqual(extractSectionItems(mealPage, "No Such Station"), []);
});

test("the two stations do not bleed into each other", () => {
  const globalFare = extractSectionItems(mealPage, "Global Fare");
  const classicKitchen = extractSectionItems(mealPage, "Classic Kitchen");
  assert.ok(classicKitchen.length > 0);
  for (const item of classicKitchen) {
    assert.ok(!globalFare.includes(item), `${item} appears in both stations`);
  }
});

test("the morning period reads its own station names", () => {
  // The source posts the morning meal under Jumpstart/Sweet Shop/Soupside
  // rather than the Global Fare/Classic Kitchen used later in the day. Reading
  // those sections is what stops breakfast from silently coming back empty.
  const globalFare = extractStationItems(breakfastPage, STATION_SECTIONS.globalFare);
  const classicKitchen = extractStationItems(breakfastPage, STATION_SECTIONS.classicKitchen);
  assert.ok(globalFare.length > 0, "morning Global Fare is populated");
  assert.ok(classicKitchen.length > 0, "morning Classic Kitchen is populated");
  assert.equal(new Set(globalFare).size, globalFare.length, "no duplicates in Global Fare");
  assert.equal(new Set(classicKitchen).size, classicKitchen.length, "no duplicates in Classic Kitchen");
});

test("the station mapping folds the morning sections in without dropping the usual ones", () => {
  assert.ok(STATION_SECTIONS.globalFare.includes("Global Fare"));
  assert.ok(STATION_SECTIONS.globalFare.includes("Jumpstart"));
  assert.ok(STATION_SECTIONS.classicKitchen.includes("Classic Kitchen"));

  // The lunch/dinner page has Global Fare and Classic Kitchen; folding in the
  // morning names must not add or lose anything there.
  assert.deepEqual(
    extractStationItems(mealPage, STATION_SECTIONS.globalFare),
    extractSectionItems(mealPage, "Global Fare")
  );
  assert.deepEqual(
    extractStationItems(mealPage, STATION_SECTIONS.classicKitchen),
    extractSectionItems(mealPage, "Classic Kitchen")
  );
});

test("a section listed twice is merged without repeating a dish", () => {
  const merged = extractStationItems(breakfastPage, ["Jumpstart", "Jumpstart", "No Such Station"]);
  assert.deepEqual(merged, extractStationItems(breakfastPage, ["Jumpstart"]));
});

test("day urls carry the requested date", () => {
  const url = new URL(buildDayUrl("2026-09-25"));
  assert.equal(url.searchParams.get("mldate"), "2026-09-25");
});

test("addDays crosses month and year boundaries", () => {
  assert.equal(addDays("2026-09-28", 7), "2026-10-05");
  assert.equal(addDays("2026-12-29", 7), "2027-01-05");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

test("the fallback file is one day, and carries ids and names only", () => {
  const meals = {
    breakfast: { classicKitchen: [{ id: "b", name: "Eggs" }], globalFare: [{ id: "a", name: "Toast" }] },
    lunch: { classicKitchen: [], globalFare: [] },
    dinner: { classicKitchen: [], globalFare: [] }
  };
  const file = buildFallbackFile({ date: "2026-12-08", meals, updatedAt: "2026-12-08T07:00:00.000Z" });

  assert.deepEqual(Object.keys(file).sort(), ["days", "menuDate", "source", "updatedAt"]);
  assert.deepEqual(Object.keys(file.days), ["2026-12-08"]);
  assert.equal(file.menuDate, "2026-12-08");
  assert.deepEqual(file.days["2026-12-08"].breakfast.globalFare, [{ id: "a", name: "Toast" }]);
  assert.deepEqual(file.days["2026-12-08"].breakfast.classicKitchen, [{ id: "b", name: "Eggs" }]);
  assert.equal(file.dishes, undefined, "no dish records in the fallback file");
});

test("the fallback file for a whole day stays small", () => {
  const meals = { breakfast: { classicKitchen: [], globalFare: [] } };
  for (const meal of ["breakfast", "lunch", "dinner"]) {
    meals[meal] = {
      globalFare: Array.from({ length: 8 }, (_, i) => ({ id: `g-${meal}-${i}`, name: `A fairly long dish name ${i}` })),
      classicKitchen: Array.from({ length: 8 }, (_, i) => ({ id: `k-${meal}-${i}`, name: `Another fairly long dish name ${i}` }))
    };
  }
  const file = buildFallbackFile({ date: "2026-12-08", meals, updatedAt: new Date().toISOString() });
  const bytes = Buffer.byteLength(JSON.stringify(file, null, 2));
  assert.ok(bytes < 40000, `the one-day file must stay small, got ${bytes}`);
});

test("the ingest body carries the days as ordered ids and the dishes once", () => {
  const days = [
    {
      date: "2026-12-08",
      meals: {
        breakfast: { globalFare: [{ id: "a", name: "Toast" }], classicKitchen: [] },
        lunch: { globalFare: [], classicKitchen: [] },
        dinner: { globalFare: [], classicKitchen: [] }
      }
    }
  ];
  const details = new Map([
    ["a", { id: "a", name: "Toast", section: "Global Fare", portion: "1 slice", nutrients: [], labels: [], ingredients: ["Bread"] }]
  ]);
  const body = buildIngestPayload(days, details);

  assert.deepEqual(body.days, [
    {
      date: "2026-12-08",
      meals: {
        breakfast: { globalFare: ["a"], classicKitchen: [] },
        lunch: { globalFare: [], classicKitchen: [] },
        dinner: { globalFare: [], classicKitchen: [] }
      }
    }
  ]);
  assert.equal(body.dishes.length, 1);
  assert.deepEqual(body.dishes[0], {
    id: "a",
    name: "Toast",
    section: "Global Fare",
    portion: "1 slice",
    nutrients: [],
    labels: [],
    ingredients: ["Bread"]
  });
});

test("the old file converts into the ingest body with stable ids", () => {
  const history = {
    days: {
      "2026-09-25": {
        breakfast: { globalFare: ["Toast"], classicKitchen: ["Eggs"] },
        lunch: { globalFare: [], classicKitchen: [] },
        dinner: { globalFare: ["Toast"], classicKitchen: [] }
      }
    },
    dishes: { Toast: { name: "Toast", section: "Global Fare", portion: "1 slice", nutrients: [["Calories", "80 cal", "4%"]], labels: [], ingredients: [] } }
  };
  const body = historyToIngestPayload(history);

  assert.equal(body.days.length, 1);
  assert.deepEqual(body.days[0].meals.breakfast.globalFare, ["legacy-toast"]);
  assert.deepEqual(body.days[0].meals.dinner.globalFare, ["legacy-toast"]);
  const toast = body.dishes.find((dish) => dish.id === "legacy-toast");
  assert.equal(toast.name, "Toast");
  assert.equal(toast.portion, "1 slice");
  assert.equal(body.dishes.length, 2, "one entry per dish id, not per occurrence");
});

test("dishes carry the source's own id, in page order", () => {
  const dishes = extractSectionDishes(mealPage, "Classic Kitchen");
  assert.ok(dishes.length > 0);
  assert.ok(dishes.every((dish) => dish.id && dish.name));
  assert.equal(new Set(dishes.map((dish) => dish.id)).size, dishes.length, "one entry per id");
  assert.ok(dishes.every((dish) => /^[0-9a-f-]{20,}$/i.test(dish.id)), "ids are source GUIDs");
  assert.deepEqual(
    extractStationDishes(mealPage, STATION_SECTIONS.classicKitchen).map((dish) => dish.name),
    extractStationItems(mealPage, STATION_SECTIONS.classicKitchen)
  );
});
