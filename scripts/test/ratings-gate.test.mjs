// A tap that cannot save a rating must not be possible. This loads each page
// with the ratings backend refusing, with it answering, and with the save
// refused, and checks the stars are grey, disabled and do no network write when
// the mechanism is down:
//   - probe refused: no clickable star, and a click sends nothing,
//   - probe answered: the stars are clickable and the dialog opens,
//   - save refused: the stars grey, the plain line shows, and just one write ran.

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
const CLOCK = "2026-12-09T12:00:00.000Z";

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

/**
 * `up` decides the ratings read; `writeOk` decides the rating save. Votes and
 * side scores always answer 503, so the page's other gates stay quiet.
 */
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
          mode.writeOk
            ? reply(200, { rating: { count: 1, average: 4, myRating: 4 } })
            : reply(503, { error: "Ratings are unavailable. Please try again." })
        );
      }
      return Promise.resolve(
        mode.up
          ? reply(200, { ratings: {} })
          : reply(503, { error: "Ratings are unavailable. Please try again." })
      );
    }
    return Promise.resolve(reply(503, { error: "Ratings are unavailable. Please try again." }));
  };
}

function beforeParse(window, calls, mode) {
  fixedClock(window, CLOCK);
  stubFetch(window, calls, mode);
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

function openPage(page, mode) {
  const calls = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", () => {});
  const dom = new JSDOM(PAGES[page], {
    url: `https://example.test/${page}`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse: (window) => beforeParse(window, calls, mode)
  });
  return { dom, calls, document: dom.window.document };
}

const click = (dom, node) =>
  node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

/** POST and DELETE calls to the routes that write. */
const writes = (calls) =>
  calls.filter(
    (call) =>
      (call.method === "POST" || call.method === "DELETE") &&
      /\/api\/(ratings|votes|side-scores)/.test(call.url)
  );

function assertGrey(stars, message) {
  assert.ok(stars.length > 0, "the stars are on screen");
  for (const star of stars) {
    assert.equal(star.disabled, true, `${message}: a star is not disabled`);
    assert.equal(star.getAttribute("aria-disabled"), "true", `${message}: aria-disabled is not true`);
    assert.equal(star.tabIndex, -1, `${message}: a star can take focus`);
  }
}

async function pickFourAndSave(dom, document) {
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

test("index.html: a refused probe leaves no clickable star and sends no write", async () => {
  const { dom, calls, document } = openPage("index.html", { up: false });
  try {
    await until(() => document.querySelectorAll(".dish-rating").length > 0, "the menu stars");
    await until(
      () => [...document.querySelectorAll(".rating-summary")]
        .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    const stars = [...document.querySelectorAll(".dish-rating")];
    assertGrey(stars, "probe refused");

    for (const star of stars.slice(0, 3)) {
      click(dom, star);
      click(dom, star.closest(".dish-meta"));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(document.getElementById("ratingDialog").open, false, "no rating dialog opens");
    assert.equal(writes(calls).length, 0, "the failure path made no write request");
  } finally {
    dom.window.close();
  }
});

test("index.html: an answered probe leaves the stars clickable", async () => {
  const { dom, document } = openPage("index.html", { up: true });
  try {
    const star = await until(
      () => document.querySelector(".dish-rating:not([disabled])"),
      "an enabled star"
    );
    assert.equal(star.getAttribute("aria-disabled"), "false");
    assert.notEqual(star.tabIndex, -1, "an enabled star can take focus");

    click(dom, star);
    await until(() => document.getElementById("ratingDialog").open, "the rating dialog");
  } finally {
    dom.window.close();
  }
});

test("index.html: a refused save greys the stars, shows the line, and writes once", async () => {
  const { dom, calls, document } = openPage("index.html", { up: true, writeOk: false });
  try {
    const star = await until(
      () => document.querySelector(".dish-rating:not([disabled])"),
      "an enabled star"
    );
    click(dom, star);
    await until(() => document.getElementById("ratingDialog").open, "the rating dialog");
    await pickFourAndSave(dom, document);

    await until(
      () => [...document.querySelectorAll(".rating-summary")]
        .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    assertGrey([...document.querySelectorAll(".dish-rating")], "save refused");
    assert.equal(writes(calls).length, 1, "the failed save is not retried");
    assert.equal(calls.find((call) => writes([call]).length).url, WORKER + "/api/ratings");
  } finally {
    dom.window.close();
  }
});

test("polls.html: a refused probe leaves no clickable star or vote and sends no write", async () => {
  const { dom, calls, document } = openPage("polls.html", { up: false });
  try {
    await until(() => document.querySelectorAll(".dish-name").length > 0, "the lineup");
    await until(
      () => [...document.querySelectorAll(".rating-summary")]
        .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    const stars = [...document.querySelectorAll(".dish-rating")];
    assertGrey(stars, "probe refused");

    click(dom, stars[0]);
    const choice = document.querySelector(".choice");
    if (choice) click(dom, choice);
    const score = document.querySelector(".score-btn");
    if (score) click(dom, score);
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(document.getElementById("ratingDialog").open, false, "no rating dialog opens");
    assert.equal(writes(calls).length, 0, "the failure path made no write request");
  } finally {
    dom.window.close();
  }
});

test("polls.html: an answered probe leaves the stars clickable", async () => {
  const { dom, document } = openPage("polls.html", { up: true });
  try {
    const star = await until(
      () => document.querySelector(".dish-rating:not([disabled])"),
      "an enabled star"
    );
    assert.equal(star.getAttribute("aria-disabled"), "false");
    click(dom, star);
    await until(() => document.getElementById("ratingDialog").open, "the rating dialog");
  } finally {
    dom.window.close();
  }
});

test("polls.html: a refused save greys the stars, shows the line, and writes once", async () => {
  const { dom, calls, document } = openPage("polls.html", { up: true, writeOk: false });
  try {
    const star = await until(
      () => document.querySelector(".dish-rating:not([disabled])"),
      "an enabled star"
    );
    click(dom, star);
    await until(() => document.getElementById("ratingDialog").open, "the rating dialog");
    await pickFourAndSave(dom, document);

    await until(
      () => [...document.querySelectorAll(".rating-summary")]
        .every((el) => el.textContent === UNAVAILABLE),
      "the ratings-unavailable line"
    );
    assertGrey([...document.querySelectorAll(".dish-rating")], "save refused");
    assert.equal(writes(calls).length, 1, "the failed save is not retried");
    assert.equal(calls.find((call) => writes([call]).length).url, WORKER + "/api/ratings");
  } finally {
    dom.window.close();
  }
});
