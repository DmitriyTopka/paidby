import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReplayGuard } from "../src/replay.js";

test("a payment header is accepted once and refused after", () => {
  const g = new ReplayGuard();
  assert.equal(g.claim("sig-A"), true);
  assert.equal(g.claim("sig-A"), false);
  assert.equal(g.claim("sig-B"), true);
});

test("used payments survive a restart", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "paidby-")), "used.txt");
  assert.equal(new ReplayGuard(file).claim("sig-A"), true);
  assert.equal(new ReplayGuard(file).claim("sig-A"), false);
});
