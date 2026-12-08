import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import {
  buildPayload,
  collectRecipeDetails,
  extractRecipeDetails,
  parseLabelNames,
  pruneDishes
} from "../fetch-menu.mjs";

const fixture = (name) =>
  gunzipSync(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))).toString("utf8");

const mealPage = fixture("meal-page.html.gz");
const breakfastPage = fixture("breakfast-page.html.gz");

const byName = (dishes, name) => dishes.find((dish) => dish.name === name);

test("reads the page's label ids with their human names", () => {
  const names = parseLabelNames(mealPage);
  assert.ok(names.size >= 10, "the filter panel lists a label per diet and allergen");
  assert.equal(names.get("50"), "Vegetarian");
  assert.equal(names.get("52"), "Vegan");
  assert.ok([...names.values()].includes("Milk"));
});

test("reads every dish on a meal page, with its section", () => {
  const dishes = extractRecipeDetails(mealPage);
  assert.ok(dishes.length >= 60, `expected the whole page, got ${dishes.length}`);
  assert.ok(dishes.every((dish) => dish.name && dish.section));
  assert.deepEqual(
    [...new Set(dishes.map((dish) => dish.section))].sort(),
    ["Classic Kitchen", "Global Fare", "Greens", "Sauce & Stone", "The Local Deli"]
  );
});

test("parses a dish's nutrition rows with the value and the % daily value", () => {
  const dish = byName(extractRecipeDetails(mealPage), "Meatball Sub");
  assert.ok(dish, "Meatball Sub is on the fixture page");
  assert.equal(dish.section, "Classic Kitchen");
  assert.equal(dish.portion, "Each per portion");
  assert.equal(dish.nutrients.length, 14);
  assert.deepEqual(dish.nutrients[0], ["Calories", "510 cal", "26%"]);
  assert.deepEqual(
    dish.nutrients.find((row) => row[0] === "Protein"),
    ["Protein", "20 g", "1%"]
  );
  assert.deepEqual(
    dish.nutrients.find((row) => row[0] === "Sodium"),
    ["Sodium", "1,100 mg", "48%"]
  );
});

test("parses a dish's allergen and diet labels with their ids", () => {
  const dish = byName(extractRecipeDetails(mealPage), "Meatball Sub");
  const names = dish.labels.map((label) => label[1]);
  for (const expected of ["Eggs", "Milk", "Soy", "Wheat", "Gluten"]) {
    assert.ok(names.includes(expected), `${expected} is listed on the dish`);
  }
  assert.ok(dish.labels.every((label) => label[0].length > 0), "every label keeps its id");
});

test("every dish on the page with a nutrition table is parsed", () => {
  const dishes = extractRecipeDetails(mealPage);
  const missing = dishes.filter((dish) => dish.nutrients.length === 0);
  assert.deepEqual(missing.map((dish) => dish.name), [], "no dish loses its table");
});

test("the morning page parses the same way", () => {
  const dishes = extractRecipeDetails(breakfastPage);
  assert.ok(dishes.length > 0);
  assert.ok(dishes.some((dish) => dish.nutrients.length > 0));
  assert.ok(dishes.every((dish) => dish.section.length > 0));
});

test("a dish with no nutrition table is kept, with no rows", () => {
  const html = `<html><body>
    <div class="k10-course k10-course_level_1">
      <div class="k10-course__name_level_1">Global Fare</div>
      <div class="k10-recipe k10-recipe_menu-item" data-labels="">
        <span class="k10-recipe__name">Plain Toast</span>
      </div>
    </div></body></html>`;
  const [dish] = extractRecipeDetails(html);
  assert.equal(dish.name, "Plain Toast");
  assert.equal(dish.section, "Global Fare");
  assert.deepEqual(dish.nutrients, []);
  assert.deepEqual(dish.labels, []);
});

test("collecting a page keeps one entry per name, preferring the one with nutrition", () => {
  const html = `<html><body>
    <div class="k10-course k10-course_level_1">
      <div class="k10-course__name_level_1">Classic Kitchen</div>
      <div class="k10-recipe k10-recipe_menu-item" data-labels="">
        <span class="k10-recipe__name">Soup</span>
      </div>
      <div class="k10-recipe k10-recipe_menu-item" data-labels="">
        <span class="k10-recipe__name">Soup</span>
        <table class="k10-popover__nutrients-table">
          <tr class="k10-popover__nutrients-table__tr">
            <td>Calories</td><td>90 cal</td><td>4%</td>
          </tr>
        </table>
      </div>
    </div></body></html>`;
  const map = collectRecipeDetails(html);
  assert.equal(map.size, 1);
  assert.equal(map.get("Soup").nutrients.length, 1);
});

test("the payload carries the dishes and leaves the old keys alone", () => {
  const day = {
    breakfast: { classicKitchen: ["Eggs"], globalFare: [] },
    lunch: { classicKitchen: [], globalFare: [] },
    dinner: { classicKitchen: [], globalFare: [] }
  };
  const dishes = { Eggs: { name: "Eggs", section: "Classic Kitchen", portion: "1 each", nutrients: [], labels: [] } };
  const payload = buildPayload({
    date: "2026-12-08",
    todayMeals: day,
    days: { "2026-12-08": day },
    dishes,
    refreshFuture: true,
    daysUpdatedAt: null
  });
  assert.deepEqual(payload.menus, day);
  assert.deepEqual(payload.days["2026-12-08"].breakfast.classicKitchen, ["Eggs"]);
  assert.equal(payload.dishes.Eggs.name, "Eggs");
});

test("pruning drops dishes no day mentions", () => {
  const day = {
    breakfast: { classicKitchen: ["Eggs"], globalFare: [] },
    lunch: { classicKitchen: [], globalFare: [] },
    dinner: { classicKitchen: [], globalFare: [] }
  };
  const pruned = pruneDishes(
    { Eggs: { name: "Eggs" }, "Old Dish": { name: "Old Dish" } },
    { "2026-12-08": day }
  );
  assert.deepEqual(Object.keys(pruned), ["Eggs"]);
});
