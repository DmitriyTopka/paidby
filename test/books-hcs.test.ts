import { test } from "node:test";
import assert from "node:assert/strict";
import { booksFrom, readBooks } from "../src/books.js";
import { buildReceipt, checkReceipt, reportHash } from "../src/hcs.js";
import type { Report } from "../src/checks.js";
import { FakeLedger } from "./fake-ledger.js";

const PAIDBY = "0.0.5001", DEMO = "0.0.5002", CLIENT = "0.0.6001", FACILITATOR = "0.0.7001";

test("books: an outside client's x402 payment is outside income, the facilitator is not the payer", async () => {
  const l = new FakeLedger();
  l.pay(CLIENT, PAIDBY, 10_000_000, 100, { feePayer: FACILITATOR });
  const b = await readBooks(l, PAIDBY, new Set([PAIDBY, DEMO]), "1000.0");
  assert.equal(b.incomeOutside, 10_000_000);
  assert.deepEqual(b.outsidePayers, [CLIENT]);
  assert.equal(b.incomeOwn, 0);
  assert.equal(b.transactions, 1);
});

test("books: money from our own demo account is not outside income", async () => {
  const l = new FakeLedger();
  l.pay(DEMO, PAIDBY, 10_000_000, 100, { feePayer: FACILITATOR });
  const b = await readBooks(l, PAIDBY, new Set([PAIDBY, DEMO]), "1000.0");
  assert.equal(b.incomeOutside, 0);
  assert.equal(b.incomeOwn, 10_000_000);
  assert.deepEqual(b.outsidePayers, []);
});

test("books: HCS fees are a cost of the service, a transfer out is another cost, a tx seen twice counts once", () => {
  const l = new FakeLedger();
  l.pay(CLIENT, PAIDBY, 10_000_000, 100, { feePayer: FACILITATOR });
  l.pay(PAIDBY, DEMO, 1_000_000, 200);
  const hcs = { ...l.txs[0], id: "0.0.5001-300-000000001", consensus: "300.000000001", name: "CONSENSUSSUBMITMESSAGE",
    transfers: [{ account: PAIDBY, amount: -80_000 }, { account: "0.0.3", amount: 80_000 }] };
  const failed = { ...l.txs[0], id: "0.0.6001-400-000000001", consensus: "400.000000001", result: "INSUFFICIENT_PAYER_BALANCE" };
  const zero = { ...l.txs[0], id: "0.0.6001-500-000000001", consensus: "500.000000001", transfers: [{ account: PAIDBY, amount: 5 }, { account: PAIDBY, amount: -5 }] };
  const reward = { ...l.txs[0], id: "0.0.6001-600-000000001", consensus: "600.000000001", transfers: [{ account: "0.0.800", amount: -42 }, { account: PAIDBY, amount: 42 }] };
  const txs = [...l.txs, hcs, hcs, failed, zero, reward];
  const b = booksFrom(PAIDBY, txs, new Set([PAIDBY, DEMO]), "0.0", "1000.0", false);
  assert.equal(b.costHcs, 80_000);
  assert.equal(b.costOther, 1_000_000 + 1000);
  assert.equal(b.incomeOutside, 10_000_000, "the failed copy of the payment is not income");
  assert.equal(b.incomeOther, 42, "a staking reward is neither outside nor own income");
  assert.equal(b.incomeOwn, 0);
  assert.equal(b.netOutside, 10_000_000 - 80_000 - 1_001_000);
  assert.equal(b.transactions, 4, "a transaction that nets to zero is not counted");
});

const report: Report = {
  subject: DEMO,
  verdict: "rejected",
  verifiedTinybars: 0,
  provisionalUntil: null,
  meaning: "A check failed.",
  signature: { id: "C5", status: "pass", reason: "signed", evidence: [] },
  payments: [{
    payment: "0.0.5001-1796328618-736791627", payers: [PAIDBY], amountTinybars: 1_000_000, consensus: "1796328618.7",
    checks: [
      { id: "C1", status: "pass", reason: "x", evidence: [] },
      { id: "C3", status: "fail", reason: "a free text reason the receipt must not carry", evidence: ["https://hashscan.io/x"] },
    ],
  }],
};

test("receipt: ids, statuses and a hash of the body, no free text from the report or the client", () => {
  const body = { ...report, paidTo: PAIDBY, feeTinybars: "10000000", mirrorCalls: 7, checkedAt: "2026-12-05T10:00:00.000Z" };
  const r = buildReceipt({ report, feeTinybars: "10000000", checkedAt: body.checkedAt, body, paidWith: "0.0.6001@1796460044.453613886" });
  assert.equal(r.verdict, "rejected");
  assert.deepEqual(r.payments, [{ id: "0.0.5001-1796328618-736791627", c: "p-f--" }]);
  assert.equal(r.paidWith, "0.0.6001@1796460044.453613886");
  assert.equal(r.signature, "pass");
  const text = JSON.stringify(r);
  assert.ok(!text.includes("free text") && !text.includes("hashscan"), "reasons and evidence stay out of the receipt");
  // Worst case the server accepts: 10 payments with long ids, every check run.
  const full = { ...report, payments: Array.from({ length: 10 }, (_, i) => ({ ...report.payments[0], payment: `0.0.999999999999@1796460044.${String(i).padStart(9, "9")}`,
    checks: ["C1", "C2", "C3", "C4", "C6"].map((id) => ({ id: id as "C1", status: "unknown" as const, reason: "", evidence: [] })) })) };
  const big = JSON.stringify(buildReceipt({ report: full, feeTinybars: "10000000", checkedAt: body.checkedAt, body: full, paidWith: "0.0.999999999999@1796460044.999999999" }));
  assert.ok(Buffer.byteLength(big) <= 1024, `10 payments fit one HCS chunk (${Buffer.byteLength(big)} bytes)`);
  // A client checks its report: drop the receipt field, hash the rest as it arrived.
  const received = JSON.parse(JSON.stringify({ ...body, receipt: { topic: "0.0.9", sequence: 1 } }));
  delete received.receipt;
  assert.equal(reportHash(received), r.reportSha256);
  assert.notEqual(reportHash({ ...received, verdict: "verified" }), r.reportSha256);
});

test("receipt check: matches, edited report, foreign writer, missing message", async () => {
  const body = { ...report, paidTo: PAIDBY, feeTinybars: "10000000", mirrorCalls: 7, checkedAt: "2026-12-05T10:00:00.000Z" };
  const onChain = buildReceipt({ report, feeTinybars: "10000000", checkedAt: body.checkedAt, body, paidWith: "x" });
  const pin = { topic: "0.0.9", writer: PAIDBY };
  const msg = { message: Buffer.from(JSON.stringify(onChain)).toString("base64"), payer_account_id: PAIDBY };
  const got = { ...body, receipt: { topic: "0.0.9", sequence: 1 } };
  assert.equal(await checkReceipt(got, async () => msg, pin), null);
  assert.match(String(await checkReceipt({ ...got, verdict: "verified" }, async () => msg, pin)), /differs/);
  assert.match(String(await checkReceipt(got, async () => ({ ...msg, payer_account_id: CLIENT }), pin)), /not by PaidBy/);
  assert.match(String(await checkReceipt(got, async () => null, pin)), /not on the mirror node/);
  assert.match(String(await checkReceipt(body, async () => msg, pin)), /no receipt/);
  assert.match(String(await checkReceipt({ ...got, receipt: { topic: "0.0.666", sequence: 1 } }, async () => msg, pin)), /not PaidBy's/);
  assert.match(String(await checkReceipt(got, async () => ({ ...msg, message: Buffer.from("not json").toString("base64") }), pin)), /not PaidBy JSON/);
});

test("consent: without a name the text is unchanged, with a name the name is signed", async () => {
  const { consentMessage } = await import("../src/checks.js");
  const base = { subject: "0.0.5002", payments: ["0.0.1@1.2"], project: "https://x" };
  assert.equal(consentMessage(base), "PaidBy verify v1\nsubject:0.0.5002\npayments:0.0.1@1.2\nproject:https://x");
  assert.equal(consentMessage({ ...base, name: "agent.eth" }), consentMessage(base) + "\nname:agent.eth");
});
