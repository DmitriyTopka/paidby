import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { ReplayGuard, paymentKey } from "../src/replay.js";

test("a payment key is accepted once and refused after", () => {
  const g = new ReplayGuard();
  assert.equal(g.claim("0.0.1@1.1"), true);
  assert.equal(g.claim("0.0.1@1.1"), false);
  assert.equal(g.claim("0.0.1@1.2"), true);
});

test("used payments survive a restart and expire after the ttl", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "paidby-")), "used.txt");
  assert.equal(new ReplayGuard(file).claim("k", 1000), true);
  const g = new ReplayGuard(file, Number.MAX_SAFE_INTEGER);
  assert.equal(g.claim("k", 2000), false);
  assert.equal(new ReplayGuard(undefined, 10).claim("k", 0), true);
});

async function signedPaymentHeader(): Promise<{ header: string; txId: string }> {
  const key = PrivateKey.generateECDSA();
  const payer = AccountId.fromString("0.0.1001");
  const txId = TransactionId.generate(payer);
  const tx = new TransferTransaction()
    .addHbarTransfer(payer, Hbar.fromTinybars(-10))
    .addHbarTransfer(AccountId.fromString("0.0.1002"), Hbar.fromTinybars(10))
    .setTransactionId(txId)
    .setNodeAccountIds([AccountId.fromString("0.0.3")])
    .freeze();
  await tx.sign(key);
  const transaction = Buffer.from(tx.toBytes()).toString("base64");
  const header = encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: { scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "10", payTo: "0.0.1002", maxTimeoutSeconds: 60, extra: {} },
    payload: { transaction },
  } as never);
  return { header, txId: txId.toString() };
}

test("the key is the Hedera transaction id, the same however the header is encoded", async () => {
  const { header, txId } = await signedPaymentHeader();
  assert.equal(paymentKey(header), txId);
  // Re-encode the same payment differently (pretty JSON): the key must not change.
  const json = Buffer.from(header, "base64").toString("utf8");
  const reencoded = Buffer.from(JSON.stringify(JSON.parse(json), null, 2)).toString("base64");
  assert.notEqual(reencoded, header);
  assert.equal(paymentKey(reencoded), txId);
});

test("junk headers give no key", () => {
  assert.equal(paymentKey("not base64 at all"), null);
  assert.equal(paymentKey(Buffer.from('{"payload":{}}').toString("base64")), null);
});

test("a claim that cannot be saved throws instead of passing silently", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paidby-"));
  const g = new ReplayGuard(path.join(dir, "used.txt"));
  fs.chmodSync(dir, 0o500); // read-only directory: the append fails
  try {
    assert.throws(() => g.claim("k"));
    assert.equal(new ReplayGuard().claim("k"), true, "an unsaved key is not left half-claimed in another guard");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test("a released claim can be used again, also after a restart", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "paidby-")), "used.txt");
  const g = new ReplayGuard(file);
  assert.equal(g.claim("k"), true);
  g.release("k");
  assert.equal(new ReplayGuard(file).claim("k"), true, "release survives a restart");
  assert.equal(g.claim("k"), true);
  assert.equal(g.claim("k"), false);
});
