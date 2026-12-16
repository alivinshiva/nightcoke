import assert from "node:assert/strict";
import test from "node:test";
import { humanDuration, isSupported, summarize } from "../index.js";

test("humanDuration formats milliseconds", () => {
  assert.equal(humanDuration(120000), "2m");
});

test("isSupported compares versions", () => {
  assert.equal(isSupported("1.2.3"), true);
  assert.equal(isSupported("0.9.0"), false);
});

test("summarize joins package names", () => {
  assert.equal(summarize([{ name: "ms", version: "2.1.2" }]), "ms@2.1.2");
});
