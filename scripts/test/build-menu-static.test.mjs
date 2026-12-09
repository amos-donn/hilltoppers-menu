import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMenuAll } from "../build-menu-static.mjs";

const dish = (name, extra = {}) => ({
  id: `id-${name}`,
  section: "Global Fare",
  portion: "1 each",
  nutrients: [["Calories", "100 cal", "5%"]],
  labels: [["50", "Vegetarian"]],
  ingredients: ["Water"],
  ...extra
});

test("one file with every day, sorted, with no duplicate dates", () => {
  const archive = {
    updatedAt: "2026-12-01T00:00:00.000Z",
    source: "menus.tenkites.com",
    days: {
      "2026-12-02": { lunch: { globalFare: ["Soup"], classicKitchen: ["Toast"] } },
      "2026-11-30": { breakfast: { globalFare: ["Eggs"], classicKitchen: [] } }
    },
    dishes: { Soup: dish("Soup"), Toast: dish("Toast"), Eggs: dish("Eggs") }
  };
  const today = {
    updatedAt: "2026-12-03T00:00:00.000Z",
    source: "menus.tenkites.com",
    days: { "2026-12-02": { lunch: { globalFare: ["Stew"], classicKitchen: ["Toast"] } } },
    dishes: { Stew: dish("Stew"), Toast: dish("Toast", { portion: "2 slices" }) }
  };

  const { file, dates } = buildMenuAll({ archive, today });
  assert.deepEqual(dates, ["2026-11-30", "2026-12-02"], "sorted by date, one entry each");
  assert.deepEqual(Object.keys(file.days), dates, "the day keys match the date list");
  assert.deepEqual(file.days["2026-12-02"].lunch.globalFare, ["Stew"], "the newest source wins the day");
  assert.equal(file.dishes.Toast.portion, "2 slices", "the newest dish detail wins");
  assert.equal(file.dishes.Soup.portion, "1 each", "an older dish is kept");
  assert.equal(file.updatedAt, today.updatedAt);
});

test("a day with no dishes is not written", () => {
  const { dates } = buildMenuAll({
    archive: {
      days: {
        "2026-12-02": { lunch: { globalFare: [], classicKitchen: [] } },
        "2026-12-03": { lunch: { globalFare: ["Soup"], classicKitchen: [] } }
      },
      dishes: {}
    }
  });
  assert.deepEqual(dates, ["2026-12-03"]);
});

test("every dish keeps its nutrition, labels, ingredients and portion", () => {
  const { dishes } = buildMenuAll({
    archive: {
      days: { "2026-12-02": { lunch: { globalFare: ["Soup"], classicKitchen: [] } } },
      dishes: { Soup: dish("Soup") }
    }
  });
  const soup = dishes.Soup;
  assert.equal(soup.name, "Soup");
  assert.equal(soup.portion, "1 each");
  assert.deepEqual(soup.nutrients, [["Calories", "100 cal", "5%"]]);
  assert.deepEqual(soup.labels, [["50", "Vegetarian"]]);
  assert.deepEqual(soup.ingredients, ["Water"]);
  assert.equal(soup.section, "Global Fare");
});
