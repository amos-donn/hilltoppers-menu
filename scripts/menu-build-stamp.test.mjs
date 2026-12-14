// The build stamp: written on every run, committed every few hours.
import assert from "node:assert/strict";
import test from "node:test";
import { STAMP_EVERY_MS, stampDue, stampFor } from "./menu-build-stamp.mjs";

const NOW = Date.parse("2026-12-14T11:00:00Z");

test("the first run always stamps", () => {
  assert.equal(stampDue({ previousMs: NaN, nowMs: NOW, dataChanged: false }), true);
  assert.equal(stampDue({ previousMs: NaN, nowMs: NOW, dataChanged: true }), true);
});

test("a run with no menu change keeps a fresh stamp and replaces an old one", () => {
  const fresh = NOW - 60 * 60 * 1000;
  assert.equal(stampDue({ previousMs: fresh, nowMs: NOW, dataChanged: false }), false);
  const old = NOW - STAMP_EVERY_MS - 60 * 1000;
  assert.equal(stampDue({ previousMs: old, nowMs: NOW, dataChanged: false }), true);
});

test("a run that changes the menu always stamps", () => {
  const fresh = NOW - 60 * 1000;
  assert.equal(stampDue({ previousMs: fresh, nowMs: NOW, dataChanged: true }), true);
});

test("the stamp says when the build ran, in UTC, and what it built", () => {
  const stamp = stampFor({ nowMs: NOW, runId: 49192402840, dataUpdatedAt: "2026-12-13T09:58:49Z" });
  assert.equal(stamp.builtAt, "2026-12-14T11:00:00.000Z");
  assert.equal(stamp.runId, "49192402840");
  assert.equal(stamp.dataUpdatedAt, "2026-12-13T09:58:49Z");

  const bare = stampFor({ nowMs: NOW });
  assert.equal(bare.runId, null);
  assert.equal(bare.dataUpdatedAt, null);
});
