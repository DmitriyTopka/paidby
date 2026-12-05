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
  const txs = [...l.txs, hcs, hcs, { ...l.txs[0], result: "INSUFFICIENT_PAYER_BALANCE" }];
  const b = booksFrom(PAIDBY, txs, new Set([PAIDBY, DEMO]), "0.0", "1000.0", false);
  assert.equal(b.costHcs, 80_000);
  assert.equal(b.costOther, 1_000_000 + 1000);
  assert.equal(b.profitOutside, 10_000_000 - 80_000);
  assert.equal(b.transactions, 3);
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
  const r = buildReceipt({ report, feeTinybars: "10000000", checkedAt: body.checkedAt, body });
  assert.equal(r.verdict, "rejected");
  assert.deepEqual(r.payments, [{ id: "0.0.5001-1796328618-736791627", checks: "C1:pass C3:fail" }]);
  assert.equal(r.signature, "pass");
  const text = JSON.stringify(r);
  assert.ok(!text.includes("free text") && !text.includes("hashscan"), "reasons and evidence stay out of the receipt");
  assert.ok(Buffer.byteLength(text) < 1024, "fits one HCS chunk");
  // A client checks its report: drop the receipt field, hash the rest as it arrived.
  const received = JSON.parse(JSON.stringify({ ...body, receipt: { topic: "0.0.9", sequence: 1 } }));
  delete received.receipt;
  assert.equal(reportHash(received), r.reportSha256);
  assert.notEqual(reportHash({ ...received, verdict: "verified" }), r.reportSha256);
});

test("receipt check: matches, edited report, foreign writer, missing message", async () => {
  const body = { ...report, paidTo: PAIDBY, feeTinybars: "10000000", mirrorCalls: 7, checkedAt: "2026-12-05T10:00:00.000Z" };
  const onChain = buildReceipt({ report, feeTinybars: "10000000", checkedAt: body.checkedAt, body });
  const msg = { message: Buffer.from(JSON.stringify(onChain)).toString("base64"), payer_account_id: PAIDBY };
  const got = { ...body, receipt: { topic: "0.0.9", sequence: 1 } };
  assert.equal(await checkReceipt(got, async () => msg, PAIDBY), null);
  assert.match(String(await checkReceipt({ ...got, verdict: "verified" }, async () => msg, PAIDBY)), /differs/);
  assert.match(String(await checkReceipt(got, async () => ({ ...msg, payer_account_id: CLIENT }), PAIDBY)), /not by PaidBy/);
  assert.match(String(await checkReceipt(got, async () => null, PAIDBY)), /not on the mirror node/);
  assert.match(String(await checkReceipt(body, async () => msg, PAIDBY)), /no receipt/);
});
