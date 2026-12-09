// The menu and its nutrition must show even when every Worker read is refused.
// This loads each page with fetch stubbed so every Worker call answers 503, and
// checks a day today and a day last week:
//   - the menu dish names appear,
//   - the nutrition panel has real values from the static file,
//   - the rating line says "Ratings not available right now",
//   - the menu made no request to the Worker at all.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "jsdom";

const ROOT = new URL("../../", import.meta.url);
const MENU = JSON.parse(readFileSync(new URL("menu-all.json", ROOT), "utf8"));
const PAGES = {
  "index.html": readFileSync(new URL("index.html", ROOT), "utf8"),
  "polls.html": readFileSync(new URL("polls.html", ROOT), "utf8")
};
const WORKER = "https://hilltoppers-menu-ratings.amos-donn.workers.dev";
const UNAVAILABLE = "Ratings not available right now";

const TODAY = "2026-12-09"; // 07:00 at the school, so the widget opens on breakfast
const LAST_WEEK = "2026-12-02";
const CLOCKS = {
  [TODAY]: "2026-12-09T12:00:00.000Z",
  [LAST_WEEK]: "2026-12-02T12:00:00.000Z"
};

/** A Date that always reports the same moment. */
function fixedClock(window, iso) {
  const RealDate = window.Date;
  const fixed = new RealDate(iso).getTime();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }
    static now() {
      return fixed;
    }
  }
  window.Date = FakeDate;
}

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body))
});

/** Every Worker call fails, the way a refused D1 read does; the menu file does not. */
function stubFetch(window, calls) {
  window.fetch = (input) => {
    const url = typeof input === "string" ? input : String(input && input.url);
    calls.push(url);
    if (url.endsWith("menu-all.json")) return Promise.resolve(reply(200, MENU));
    if (url.startsWith(WORKER)) {
      return Promise.resolve(reply(503, { error: "Ratings are unavailable. Please try again." }));
    }
    return Promise.reject(new Error(`offline in test: ${url}`));
  };
}

function beforeParse(window, iso, calls) {
  fixedClock(window, iso);
  stubFetch(window, calls);
  window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  });
  if (window.HTMLDialogElement) {
    const proto = window.HTMLDialogElement.prototype;
    if (!proto.showModal) proto.showModal = function () { this.open = true; };
    if (!proto.close) proto.close = function () { this.open = false; };
  }
  if (!window.CSS) window.CSS = {};
  if (!window.CSS.escape) {
    window.CSS.escape = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
  }
  if (window.crypto && !window.crypto.randomUUID) {
    window.crypto.randomUUID = () =>
      "00000000-0000-4000-8000-" + String(Date.now()).padStart(12, "0");
  }
}

async function until(check, label, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function openPage(page, date) {
  const calls = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM(PAGES[page], {
    url: `https://example.test/${page}`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse: (window) => beforeParse(window, CLOCKS[date], calls)
  });
  return { dom, calls, document: dom.window.document };
}

function expectedDish(date, meal) {
  const day = MENU.days[date];
  assert.ok(day, `menu-all.json has ${date}`);
  const entry = day[meal] || {};
  const names = [...(entry.globalFare || []), ...(entry.classicKitchen || [])];
  assert.ok(names.length, `${date} ${meal} has dishes`);
  return names[0];
}

function clickInfo(document, dishName) {
  const button = [...document.querySelectorAll(".dish-info")].find(
    (node) => node.dataset.dishName === dishName
  );
  assert.ok(button, `a nutrition button for ${dishName} is on screen`);
  button.dispatchEvent(new document.defaultView.MouseEvent("click", { bubbles: true }));
  return document.querySelector(".nutrition-panel");
}

function assertNutrition(panel, dishName) {
  assert.ok(panel, "the nutrition panel is in the page");
  const detail = MENU.dishes[dishName];
  assert.ok(detail && detail.nutrients.length, `${dishName} has nutrition in the file`);
  const text = panel.textContent;
  assert.match(text, /Calories/, "the panel shows the calorie row");
  const calories = detail.nutrients.find((row) => row[0] === "Calories");
  assert.ok(text.includes(calories[1]), `the panel shows the file's value (${calories[1]})`);
}

test("index.html draws today and its nutrition with the Worker refusing every read", async () => {
  const { dom, calls, document } = openPage("index.html", TODAY);
  try {
    const dish = expectedDish(TODAY, "breakfast");
    await until(
      () => [...document.querySelectorAll(".dining-item-name")].some((el) => el.textContent === dish),
      "the menu to draw"
    );
    assert.ok(
      [...document.querySelectorAll(".dining-item-name")].some((el) => el.textContent === dish),
      `the menu shows ${dish}`
    );
    assert.equal(
      calls.filter((url) => url.includes("/api/menu")).length,
      0,
      "the menu made no request to the Worker"
    );

    assertNutrition(clickInfo(document, dish), dish);

    await until(
      () => [...document.querySelectorAll(".rating-summary")].length > 0
        && [...document.querySelectorAll(".rating-summary")]
          .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    assert.equal(
      [...document.querySelectorAll(".rating-summary")].every((el) => el.textContent !== "No ratings yet"),
      true,
      "a refused read is not shown as No ratings yet"
    );
  } finally {
    dom.window.close();
  }
});

test("index.html draws a day last week and its nutrition the same way", async () => {
  const { dom, document } = openPage("index.html", LAST_WEEK);
  try {
    const dish = expectedDish(LAST_WEEK, "breakfast");
    await until(
      () => [...document.querySelectorAll(".dining-item-name")].some((el) => el.textContent === dish),
      "last week's menu to draw"
    );
    assertNutrition(clickInfo(document, dish), dish);
    await until(
      () => [...document.querySelectorAll(".rating-summary")].length > 0
        && [...document.querySelectorAll(".rating-summary")]
          .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
  } finally {
    dom.window.close();
  }
});

test("polls.html draws today's lineup and nutrition with the Worker refusing every read", async () => {
  const { dom, calls, document } = openPage("polls.html", TODAY);
  try {
    const dish = expectedDish(TODAY, "lunch");
    await until(
      () => [...document.querySelectorAll(".dish-name")].some((el) => el.textContent === dish),
      "the lineup to draw"
    );
    assert.equal(
      calls.filter((url) => url.includes("/api/menu")).length,
      0,
      "the lineup made no request to the Worker"
    );

    assertNutrition(clickInfo(document, dish), dish);

    await until(
      () => [...document.querySelectorAll(".rating-summary")].length > 0
        && [...document.querySelectorAll(".rating-summary")]
          .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    assert.match(
      document.getElementById("voteProgressLabel").textContent,
      /Votes are not available right now/,
      "the vote count says it is unavailable"
    );
  } finally {
    dom.window.close();
  }
});

test("polls.html draws a day last week and its nutrition the same way", async () => {
  const { dom, document } = openPage("polls.html", LAST_WEEK);
  try {
    const dish = expectedDish(LAST_WEEK, "lunch");
    await until(
      () => [...document.querySelectorAll(".dish-name")].some((el) => el.textContent === dish),
      "last week's lineup to draw"
    );
    assertNutrition(clickInfo(document, dish), dish);
    await until(
      () => [...document.querySelectorAll(".rating-summary")].length > 0
        && [...document.querySelectorAll(".rating-summary")]
          .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
  } finally {
    dom.window.close();
  }
});
