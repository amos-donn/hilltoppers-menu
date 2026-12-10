// Today is the default, and history is a deliberate ask.
//
// The owner's rule: a first page load reads today only, and anything historical
// is one call, made by the click or tab that shows it, then kept for the
// session. This loads each page with the Worker refusing every read and records
// the URLs, so the assertion is about what the pages ask for, not about what a
// stub is willing to answer.
//
// It also checks the menu itself: browsing a day must cost no Worker request,
// because every day comes from menu-all.json.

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
const TODAY = "2026-12-09";
const ISO = "2026-12-09T12:00:00.000Z";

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

const EMPTY_TALLY = { ratings: 0, raters: 0, dishes: 0, average: 0 };
const STATS = {
  totalRatings: 4,
  raters: 2,
  catalogue: 2,
  ratedDishes: 1,
  average: 4.5,
  ratingsPerRater: 2,
  date: TODAY,
  today: { totalRatings: 4, raters: 2, ratedDishes: 1, average: 4.5, ratingsPerRater: 2 },
  stations: [],
  periods: [
    { period: "breakfast", ...EMPTY_TALLY, ratingsPerRater: 0, today: { ...EMPTY_TALLY, ratingsPerRater: 0 } },
    { period: "lunch", ...EMPTY_TALLY, ratingsPerRater: 0, today: { ...EMPTY_TALLY, ratingsPerRater: 0 } },
    { period: "dinner", ...EMPTY_TALLY, ratingsPerRater: 0, today: { ...EMPTY_TALLY, ratingsPerRater: 0 } }
  ],
  people: { votes: 0, ratings: 2, both: 0, unmatched: { votes: 0, ratings: 0 } },
  asOf: ISO
};
const DISHES = [
  { id: "salmon", name: "Salmon", firstSeen: "2026-12-01", lastSeen: TODAY, count: 4, average: 4.5 }
];

/**
 * The Worker answers the day's reads, so a successful fetch can be told from a
 * failed one: a failed read may be retried, a session cache may not.
 */
function workerReply(url) {
  if (url.includes("/api/ratings?")) return reply(200, { ratings: {}, asOf: ISO });
  if (url.includes("/api/stats")) return reply(200, STATS);
  if (url.includes("/api/dishes?scope=all")) return reply(200, { scope: "all", period: null, date: TODAY, dishes: DISHES });
  if (url.includes("/api/dishes")) return reply(200, { scope: "today", period: null, date: TODAY, dishes: DISHES });
  if (url.includes("/api/leaderboard")) {
    return reply(200, { dishes: [], totals: { ratings: 4 }, todayLunch: null, minComparisons: 5, separated: false });
  }
  if (url.includes("/api/ratings/daily")) {
    return reply(200, { date: TODAY, period: null, category: null, total: 0, days: [] });
  }
  return reply(503, { error: "Ratings are unavailable. Please try again." });
}

/** Every Worker call is answered, or refused for the poll; the menu file is not. */
function stubFetch(window, calls) {
  window.fetch = (input) => {
    const url = typeof input === "string" ? input : String(input && input.url);
    calls.push(url);
    if (url.endsWith("menu-all.json")) return Promise.resolve(reply(200, MENU));
    if (url.startsWith(WORKER)) return Promise.resolve(workerReply(url));
    return Promise.reject(new Error(`offline in test: ${url}`));
  };
}

function beforeParse(window, calls) {
  fixedClock(window, ISO);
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

function openPage(page) {
  const calls = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM(PAGES[page], {
    url: `https://example.test/${page}`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse: (window) => beforeParse(window, calls)
  });
  return { dom, calls, document: dom.window.document };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await sleep(25);
  }
}

const workerCalls = (calls) => calls.filter((url) => url.startsWith(WORKER));

test("the menu page's first load reads today only, and asks the Worker for no menu", async () => {
  const { dom, calls } = openPage("index.html");
  try {
    await until(() => workerCalls(calls).some((url) => url.includes("/api/ratings?")), "the day's ratings");
    await sleep(150);
    const asked = workerCalls(calls);

    assert.equal(
      asked.filter((url) => url.includes("/api/menu")).length,
      0,
      "the menu made no request to the Worker"
    );
    assert.equal(
      asked.filter((url) => url.includes("/api/dishes?scope=all")).length,
      0,
      "a first load asked for the all-time ranking"
    );
    assert.equal(
      asked.filter((url) => url.includes("/api/leaderboard")).length,
      0,
      "a first load asked for the strength table"
    );
    assert.equal(
      asked.filter((url) => url.includes("/api/ratings/daily")).length,
      0,
      "a first load asked for the all-time histogram"
    );
    assert.equal(
      asked.filter((url) => url.includes("/api/stats")).length,
      0,
      "the dashboard tab was never opened, so it never loaded"
    );

    const rating = asked.find((url) => url.includes("/api/ratings?"));
    // A dish keeps its ratings across every day it is served, so the stars read
    // the dish's own record: one cached row, the same cost as one day of it.
    assert.match(rating, /scope=all/, "the rating read asks for the dish's own record");
    assert.doesNotMatch(rating, /date=/, "the stars are not narrowed to one day");
  } finally {
    dom.window.close();
  }
});

test("the dashboard tab asks for today, and the all-time ranking waits for its tab", async () => {
  const { dom, calls, document } = openPage("index.html");
  try {
    await until(() => workerCalls(calls).some((url) => url.includes("/api/ratings?")), "the day's ratings");

    // Opening the tab is the click that asks for the day's numbers.
    dom.window.location.hash = "#dashboard";
    dom.window.dispatchEvent(new dom.window.HashChangeEvent("hashchange"));
    await until(() => workerCalls(calls).some((url) => url.includes("/api/stats")), "the day's stats");
    await sleep(150);

    assert.ok(
      workerCalls(calls).some((url) => url.includes("/api/dishes?scope=today")),
      "the dashboard read today's dish list"
    );
    assert.equal(
      workerCalls(calls).filter((url) => url.includes("/api/dishes?scope=all")).length,
      0,
      "the dashboard read the all-time ranking before anyone asked"
    );

    // Picking the all-time tab is the ask: one call, then kept.
    document
      .getElementById("scopeAll")
      .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await until(
      () => workerCalls(calls).filter((url) => url.includes("/api/dishes?scope=all")).length === 1,
      "one all-time call"
    );
    // Let that response land in the page's memory before asking again.
    await sleep(250);

    // Clicking it again is not a new read: the list is in memory for the session.
    document
      .getElementById("scopeToday")
      .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    document
      .getElementById("scopeAll")
      .dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await sleep(200);
    assert.equal(
      workerCalls(calls).filter((url) => url.includes("/api/dishes?scope=all")).length,
      1,
      "the all-time ranking was fetched again on a second view"
    );
  } finally {
    dom.window.close();
  }
});

test("the poll page's first load reads today's vote, not the history", async () => {
  const { dom, calls } = openPage("polls.html");
  try {
    await until(() => workerCalls(calls).some((url) => url.includes("/api/votes/day")), "today's vote");
    await sleep(200);
    const asked = workerCalls(calls);

    assert.equal(
      asked.filter((url) => url.includes("/api/votes/history")).length,
      0,
      "a first load asked for every day with votes"
    );
    assert.equal(
      asked.filter((url) => url.includes("/api/menu")).length,
      0,
      "the lineup made no request to the Worker"
    );

    const rating = asked.find((url) => url.includes("/api/ratings?"));
    assert.ok(rating, "the lineup asks for dish ratings");
    assert.match(rating, /scope=all/, "the lineup reads the dish's own record");
  } finally {
    dom.window.close();
  }
});
