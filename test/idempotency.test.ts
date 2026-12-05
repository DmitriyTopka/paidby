import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { IdempotencyStore, idempotency } from "../src/idempotency.js";

test("store: replay once paid, busy while running, stale and expired entries run again", () => {
  const s = new IdempotencyStore(1000, 2);
  assert.deepEqual(s.check("k", 0), { kind: "run" });
  assert.deepEqual(s.check("k", 1), { kind: "busy" });
  s.finish("k", true, { v: 1 }, 2);
  assert.deepEqual(s.check("k", 3), { kind: "replay", body: { v: 1 } });
  assert.deepEqual(s.check("k", 2000), { kind: "run" }, "an expired answer is not replayed");
  assert.deepEqual(s.check("k", 2000 + 5 * 60 * 1000), { kind: "run" }, "a run whose end was never seen goes stale");
});

test("store: only paid answers are kept, and the store stays bounded", () => {
  const s = new IdempotencyStore(1000, 2);
  s.check("a", 0); s.finish("a", false, { pay: true }, 0);
  assert.deepEqual(s.check("a", 1), { kind: "run" }, "an unpaid answer is not stored");
  s.finish("a", true, 1, 1);
  s.check("b", 2); s.finish("b", true, 2, 2);
  s.check("c", 3); s.finish("c", true, 3, 3);
  assert.deepEqual(s.check("a", 4), { kind: "run" }, "the oldest entry made room");
  assert.deepEqual(s.check("c", 4), { kind: "replay", body: 3 });
});

// A stand-in for the x402 middleware: no payment header means 402. Otherwise it holds res.end back until the
// handler is done, then settles (one charge) and adds PAYMENT-RESPONSE, or answers 402 if the payment is "bad".
async function server(handlerDelayMs = 0) {
  let charges = 0;
  const app = express();
  app.use(express.json());
  app.post("/verify", idempotency(new IdempotencyStore()));
  app.use((req, res, next) => {
    if (!req.header("payment-signature")) { res.status(402).json({ error: "pay" }); return; }
    const end = res.end.bind(res) as (...a: unknown[]) => unknown;
    res.end = ((...a: unknown[]) => {
      res.end = end as typeof res.end;
      if (res.statusCode >= 400) return end(...a);
      if (req.header("payment-signature") === "bad") { res.status(402); return end(JSON.stringify({ error: "settlement_failed" })); }
      charges++;
      res.setHeader("PAYMENT-RESPONSE", "settled");
      return end(...a);
    }) as typeof res.end;
    next();
  });
  app.post("/verify", async (req, res) => {
    if (handlerDelayMs) await new Promise((r) => setTimeout(r, handlerDelayMs));
    if (req.body.bad) { res.status(400).json({ error: "bad" }); return; }
    res.json({ verdict: "rejected", n: charges });
  });
  const srv = app.listen(0);
  await new Promise((r) => srv.once("listening", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/verify`;
  const post = (body: object, headers: Record<string, string>, signal?: AbortSignal) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  return { post, charges: () => charges, close: () => srv.close() };
}

test("http: a paid retry with the same key is not charged again", async () => {
  const s = await server();
  try {
    const body = { subject: "0.0.1" };
    assert.equal((await s.post(body, { "idempotency-key": "k1" })).status, 402, "first call without payment asks to pay");
    const first = await s.post(body, { "idempotency-key": "k1", "payment-signature": "p1" });
    assert.equal(first.status, 200);
    const a = await first.json();
    const again = await s.post(body, { "idempotency-key": "k1", "payment-signature": "p2" });
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await again.json(), a);
    assert.equal(s.charges(), 1, "the fresh payment on the retry was never taken");
    // The same key with another body is another request (another client may have picked the same key).
    assert.equal((await s.post({ subject: "0.0.2" }, { "idempotency-key": "k1", "payment-signature": "p3" })).status, 200);
    assert.equal(s.charges(), 2);
    // Without the header nothing changes: every paid call is a new check.
    await s.post(body, { "payment-signature": "p4" });
    await s.post(body, { "payment-signature": "p5" });
    assert.equal(s.charges(), 4);
    // A payment that fails to settle is not stored: the retry asks for payment again.
    assert.equal((await s.post({ subject: "0.0.9" }, { "idempotency-key": "k3", "payment-signature": "bad" })).status, 402);
    const retry = await s.post({ subject: "0.0.9" }, { "idempotency-key": "k3", "payment-signature": "p9" });
    assert.equal(retry.headers.get("idempotent-replayed"), null);
    assert.equal(s.charges(), 5);
    // A failed call (400) is not stored, so the client can fix the body under a new key or retry.
    assert.equal((await s.post({ bad: true }, { "idempotency-key": "k2", "payment-signature": "p6" })).status, 400);
    assert.equal((await s.post({ bad: true }, { "idempotency-key": "k2", "payment-signature": "p7" })).status, 400);
    assert.equal((await s.post(body, { "idempotency-key": "x".repeat(300), "payment-signature": "p8" })).status, 400);
  } finally {
    s.close();
  }
});

test("http: a client that hangs up mid-request is charged once and its retry gets the stored answer", async () => {
  const s = await server(150);
  try {
    const body = { subject: "0.0.7" };
    const ac = new AbortController();
    const first = s.post(body, { "idempotency-key": "drop", "payment-signature": "p1" }, ac.signal).catch(() => "aborted");
    setTimeout(() => ac.abort(), 30);
    assert.equal(await first, "aborted");
    const busy = await s.post(body, { "idempotency-key": "drop", "payment-signature": "p2" });
    assert.equal(busy.status, 409, "still running after the hang-up");
    await new Promise((r) => setTimeout(r, 250));
    const retry = await s.post(body, { "idempotency-key": "drop", "payment-signature": "p3" });
    assert.equal(retry.headers.get("idempotent-replayed"), "true");
    assert.equal(s.charges(), 1);
  } finally {
    s.close();
  }
});
