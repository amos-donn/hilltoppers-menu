// The streak note: once on the first saved rating of a day, never twice, never
// on a refused save, honest about weekends, and quiet when storage is cleared
// or reduced motion is on.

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
const STREAK_KEY = "hilltoppers.streak-v1";
const PERSON_KEY = "hilltoppers.person-id";
const LINE = "Keep rating to keep the streak going!";

const WED = "2026-12-09T12:00:00.000Z"; // Wednesday
const SAT = "2026-12-12T12:00:00.000Z"; // Saturday, a freeze day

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

/** Ratings work; every other Worker route is down, which is enough for the menu. */
function stubFetch(window, calls, mode) {
  window.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input && input.url);
    const method = (init && init.method) || "GET";
    calls.push({ url, method });
    if (url.endsWith("menu-all.json")) return Promise.resolve(reply(200, MENU));
    if (!url.startsWith(WORKER)) return Promise.reject(new Error(`offline in test: ${url}`));
    if (url.includes("/api/dishes/catalog")) return Promise.resolve(reply(200, {}));
    if (url.startsWith(WORKER + "/api/ratings")) {
      if (method === "POST" || method === "DELETE") {
        return Promise.resolve(
          mode.save
            ? reply(200, { rating: { count: 1, average: 4, myRating: 4 } })
            : reply(503, { error: "Ratings are unavailable. Please try again." })
        );
      }
      return Promise.resolve(reply(200, { ratings: {} }));
    }
    return Promise.resolve(reply(503, { error: "Ratings are unavailable. Please try again." }));
  };
}

function beforeParse(window, calls, mode) {
  fixedClock(window, mode.clock);
  stubFetch(window, calls, mode);
  window.matchMedia = (query) => ({
    matches: Boolean(mode.reduceMotion) && String(query).includes("prefers-reduced-motion"),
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

function openPage(page, mode) {
  const calls = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM(PAGES[page], {
    url: `https://example.test/${page}`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse: (window) => beforeParse(window, calls, { save: true, ...mode })
  });
  return { dom, calls, document: dom.window.document };
}

const click = (dom, node) =>
  node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

/** Opens the rating dialog and saves four stars on the first enabled dish. */
async function rateOnce(dom, document) {
  const star = await until(
    () => document.querySelector(".dish-rating:not([disabled])"),
    "an enabled star"
  );
  click(dom, star);
  await until(() => document.getElementById("ratingDialog").open, "the rating dialog");
  const stars = [...document.querySelectorAll(".rating-dialog-star")];
  assert.equal(stars.length, 5, "the dialog has five stars");
  click(dom, stars[3]);
  await until(
    () => document.getElementById("ratingDialogSave").disabled === false,
    "Save to enable"
  );
  document.getElementById("ratingDialogForm").dispatchEvent(
    new dom.window.Event("submit", { bubbles: true, cancelable: true })
  );
}

const toast = (document) => document.querySelector(".streak-toast");

function streakRecord(window, days = {}) {
  const person = window.localStorage.getItem(PERSON_KEY);
  assert.ok(person, "the page made a browser id");
  window.localStorage.setItem(
    STREAK_KEY,
    JSON.stringify({ person, days, dismissedOn: null, off: false })
  );
  return person;
}

test("a first save shows the toast once, with one day and the week", async () => {
  const { dom, document } = openPage("index.html", { clock: WED });
  try {
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");

    assert.equal(card.getAttribute("role"), "status");
    assert.equal(card.getAttribute("aria-live"), "polite");
    assert.equal(card.querySelector(".streak-line").textContent, LINE);
    assert.equal(card.querySelector(".streak-count").textContent, "1 day");
    assert.equal(card.querySelectorAll(".streak-box").length, 7, "seven day boxes");
    assert.equal(
      card.querySelectorAll(".streak-label")[0].textContent,
      "Mo",
      "the week starts on Monday"
    );
    const today = card.querySelector(".streak-box.is-rated");
    assert.ok(today, "today's box is filled");
    assert.ok(today.querySelector(".streak-fire"), "today's box carries the fire");

    const record = JSON.parse(dom.window.localStorage.getItem(STREAK_KEY));
    assert.deepEqual(record.days, { "2026-12-09": true });

    // A second save the same day: no second note.
    click(dom, card.querySelector(".streak-close"));
    assert.equal(toast(document), null, "the close removes the note");
    await rateOnce(dom, document);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(toast(document), null, "a second save the same day shows nothing");
  } finally {
    dom.window.close();
  }
});

test("a refused save shows no toast and records no day", async () => {
  const { dom, document } = openPage("index.html", { clock: WED, save: false });
  try {
    await rateOnce(dom, document);
    await until(
      () => document.querySelector(".rating-summary")?.textContent === "Ratings not available right now",
      "the refused save"
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(toast(document), null);
    assert.equal(dom.window.localStorage.getItem(STREAK_KEY), null);
  } finally {
    dom.window.close();
  }
});

test("weekend days do not break the streak", async () => {
  const { dom, document } = openPage("index.html", { clock: SAT });
  try {
    streakRecord(dom.window, { "2026-12-10": true, "2026-12-11": true });
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    // Thursday and Friday count; Saturday is free and Sunday is still ahead.
    assert.equal(card.querySelector(".streak-count").textContent, "2 days");
    assert.equal(card.querySelectorAll(".streak-box.is-freeze").length, 2);
  } finally {
    dom.window.close();
  }
});

test("a cleared storage shows the note once and starts at one", async () => {
  const { dom, document } = openPage("index.html", { clock: WED });
  try {
    assert.equal(dom.window.localStorage.getItem(STREAK_KEY), null);
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    assert.equal(card.querySelector(".streak-count").textContent, "1 day");
    assert.deepEqual(
      Object.keys(JSON.parse(dom.window.localStorage.getItem(STREAK_KEY)).days),
      ["2026-12-09"]
    );
  } finally {
    dom.window.close();
  }
});

test("the close hides the note for that day and remembers it", async () => {
  const { dom, document } = openPage("index.html", { clock: WED });
  try {
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    click(dom, card.querySelector(".streak-close"));
    assert.equal(toast(document), null);
    const record = JSON.parse(dom.window.localStorage.getItem(STREAK_KEY));
    assert.equal(record.dismissedOn, "2026-12-09");
    assert.equal(record.off, false);
  } finally {
    dom.window.close();
  }
});

test("Don't show this again is remembered", async () => {
  const { dom, document } = openPage("index.html", { clock: WED });
  try {
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    click(dom, card.querySelector(".streak-off"));
    assert.equal(toast(document), null);
    const record = JSON.parse(dom.window.localStorage.getItem(STREAK_KEY));
    assert.equal(record.off, true);
  } finally {
    dom.window.close();
  }
});

test("reduced motion shows the note without the spin", async () => {
  const { dom, document } = openPage("index.html", { clock: WED, reduceMotion: true });
  try {
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    assert.equal(card.classList.contains("is-still"), true);
    assert.equal(card.classList.contains("is-entering"), false);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(card.classList.contains("is-settled"), false, "no pulse starts");
  } finally {
    dom.window.close();
  }
});

test("polls.html shows the note after its first saved rating", async () => {
  const { dom, document } = openPage("polls.html", { clock: WED });
  try {
    await rateOnce(dom, document);
    const card = await until(() => toast(document), "the streak note");
    assert.equal(card.querySelector(".streak-line").textContent, LINE);
    assert.equal(card.querySelectorAll(".streak-box").length, 7);
  } finally {
    dom.window.close();
  }
});
