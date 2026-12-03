import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hiero-ledger/sdk";
import { consentMessage, DEFAULT_OPTIONS, verifyRevenue, type CheckOptions, type VerifyInput } from "../src/checks.js";
import { FakeLedger } from "./fake-ledger.js";

const FAUCET = "0.0.2";
const SUBJECT = "0.0.5001";
const STRANGER = "0.0.6001";
const FACILITATOR = "0.0.7162784";

function world() {
  const l = new FakeLedger();
  const key = PrivateKey.generateECDSA();
  l.keys.set(SUBJECT, { type: "ECDSA_SECP256K1", key: key.publicKey.toStringRaw() });
  l.pay(FAUCET, SUBJECT, 1_000_000_000, 100);
  l.pay(FAUCET, STRANGER, 1_000_000_000, 110);
  const opt: CheckOptions = { ...DEFAULT_OPTIONS, ownAccounts: new Set(["0.0.9999"]), now: "2000000000.0" };
  const sign = (payments: string[], project = "https://example.org/p") => {
    const base = { subject: SUBJECT, payments, project };
    return { ...base, signature: Buffer.from(key.sign(Buffer.from(consentMessage(base)))).toString("hex") } as VerifyInput;
  };
  return { l, opt, sign, key };
}

const status = (r: Awaited<ReturnType<typeof verifyRevenue>>, id: string) =>
  r.payments[0].checks.find((c) => c.id === id)?.status;

test("verified: a faucet-funded stranger pays the subject over x402", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200, { feePayer: FACILITATOR });
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(r.verdict, "verified");
  assert.equal(r.verifiedTinybars, 10_000_000);
  assert.equal(r.payments[0].payer, STRANGER, "the facilitator paying the fee is not the payer");
});

test("C1 fails: payment not found, failed, or not to the subject", async () => {
  const { l, opt, sign } = world();
  assert.equal(status(await verifyRevenue(l, sign(["0.0.1@1.1"]), opt), "C1"), "fail");
  const failed = l.pay(STRANGER, SUBJECT, 5, 200, { result: "INSUFFICIENT_PAYER_BALANCE" });
  assert.equal(status(await verifyRevenue(l, sign([failed]), opt), "C1"), "fail");
  const elsewhere = l.pay(STRANGER, "0.0.7777", 5, 210);
  const r = await verifyRevenue(l, sign([elsewhere]), opt);
  assert.equal(status(r, "C1"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("C3 fails: the subject funded the payer one hop back", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6002";
  l.pay(SUBJECT, sock, 50_000_000, 150);
  const p = l.pay(sock, SUBJECT, 10_000_000, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("C3 fails: two hops back through a middle account", async () => {
  const { l, opt, sign } = world();
  const mid = "0.0.6003", sock = "0.0.6004";
  l.pay(SUBJECT, mid, 80_000_000, 140);
  l.pay(mid, sock, 60_000_000, 150);
  const p = l.pay(sock, SUBJECT, 10_000_000, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "fail");
  assert.match(r.payments[0].checks.find((c) => c.id === "C3")!.reason, /2 hops/);
});

test("C3 looks only at funding before the payment; money sent later is C4's job", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  l.pay(SUBJECT, STRANGER, 1_000, 300); // subject funds the payer only after being paid
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "pass");
  assert.equal(status(r, "C4"), "fail");
});

test("C3 treats faucet and treasury funding as neutral, not as a funder to walk", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  const c3 = (await verifyRevenue(l, sign([p]), opt)).payments[0].checks.find((c) => c.id === "C3")!;
  assert.equal(c3.status, "pass");
  assert.match(c3.reason, /system accounts/);
});

test("C4 fails: the subject pays the payer back later", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  l.pay(SUBJECT, STRANGER, 9_000_000, 260);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C4"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("C5 fails: signature by another key, or over different payments", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  const other = PrivateKey.generateECDSA();
  const base = { subject: SUBJECT, payments: [p], project: "x" };
  const forged = { ...base, signature: Buffer.from(other.sign(Buffer.from(consentMessage(base)))).toString("hex") };
  assert.equal((await verifyRevenue(l, forged, opt)).signature.status, "fail");
  const signedOther = { ...sign(["0.0.1@1.1"]), payments: [p] };
  const r = await verifyRevenue(l, signedOther, opt);
  assert.equal(r.signature.status, "fail");
  assert.equal(r.verdict, "rejected");
});

test("C6 fails: PaidBy's own accounts never count as revenue", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  const r = await verifyRevenue(l, sign([p]), { ...opt, ownAccounts: new Set([STRANGER]) });
  assert.equal(status(r, "C6"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("unverified: payer history too long to walk is not a pass", async () => {
  const { l, opt, sign } = world();
  const busy = "0.0.6005";
  for (let i = 0; i < 30; i++) l.pay(`0.0.${7000 + i}`, busy, 1_000, 120 + i);
  const p = l.pay(busy, SUBJECT, 10_000_000, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "unknown");
  assert.equal(r.verdict, "unverified");
  assert.equal(r.verifiedTinybars, 0);
});

test("the same payment written two ways counts once", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200, { feePayer: FACILITATOR }); // 0.0.X@200.000000123
  const [acc, rest] = p.split("@");
  const [sec, nanos] = rest.split(".");
  const other = `${acc}-${sec}-${String(Number(nanos))}`; // same id, dash form, nanos without padding
  const r = await verifyRevenue(l, sign([p, other]), opt);
  assert.equal(r.verdict, "verified");
  assert.equal(r.payments.length, 1);
  assert.equal(r.verifiedTinybars, 10_000_000);
});

test("C3 fails when the subject is a minor co-sender of the payer's funding", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6010";
  l.payMany([[STRANGER, 900_000_000], [SUBJECT, 50_000_000]], sock, 150);
  const p = l.pay(sock, SUBJECT, 10_000_000, 200);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C3"), "fail");
});

test("C4 fails when the money goes back through a middle account", async () => {
  const { l, opt, sign } = world();
  const mid = "0.0.6011";
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  l.pay(SUBJECT, mid, 9_000_000, 250);
  l.pay(mid, STRANGER, 8_000_000, 260);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C4"), "fail");
  assert.match(r.payments[0].checks.find((c) => c.id === "C4")!.reason, /2 hops/);
});

test("C4 fails when the subject is a minor co-sender of the payment back", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, 10_000_000, 200);
  l.payMany([["0.0.6012", 50_000_000], [SUBJECT, 1_000_000]], STRANGER, 250);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C4"), "fail");
});

test("an account that paid only the network fee of a funding transfer did not fund the payer", async () => {
  const { l, opt, sign } = world();
  const payer = "0.0.6013";
  l.pay(STRANGER, payer, 50_000_000, 150, { feePayer: SUBJECT }); // subject relayed it, like an x402 facilitator
  const p = l.pay(payer, SUBJECT, 10_000_000, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "pass");
  assert.equal(r.verdict, "verified");
});
