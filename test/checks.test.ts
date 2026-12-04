import { test } from "node:test";
import assert from "node:assert/strict";
import { PrivateKey } from "@hiero-ledger/sdk";
import { consentMessage, DEFAULT_OPTIONS, verifyRevenue, type CheckOptions, type VerifyInput } from "../src/checks.js";
import { BudgetExceeded, fromMirror } from "../src/ledger.js";
import { FakeLedger } from "./fake-ledger.js";

const FAUCET = "0.0.2";
const SUBJECT = "0.0.5001";
const STRANGER = "0.0.6001";
const FACILITATOR = "0.0.7162784";
const HBAR = 100_000_000;

/** A world where STRANGER is a real customer: faucet-funded, but it has paid two other sellers on its own. */
function world() {
  const l = new FakeLedger();
  const key = PrivateKey.generateECDSA();
  l.keys.set(SUBJECT, { type: "ECDSA_SECP256K1", key: key.publicKey.toStringRaw() });
  l.pay(FAUCET, SUBJECT, 10 * HBAR, 100);
  l.pay(FAUCET, STRANGER, 10 * HBAR, 110);
  l.pay(STRANGER, "0.0.8001", HBAR / 5, 120);
  l.pay(STRANGER, "0.0.8002", HBAR / 5, 130);
  const opt: CheckOptions = { ...DEFAULT_OPTIONS, ownAccounts: new Set(["0.0.9999"]), now: "2000000000.0" };
  const sign = (payments: string[], project = "https://example.org/p") => {
    const base = { subject: SUBJECT, payments, project };
    return { ...base, signature: Buffer.from(key.sign(Buffer.from(consentMessage(base)))).toString("hex") } as VerifyInput;
  };
  return { l, opt, sign, key };
}

type R = Awaited<ReturnType<typeof verifyRevenue>>;
const check = (r: R, id: string, i = 0) => r.payments[i].checks.find((c) => c.id === id);
const status = (r: R, id: string, i = 0) => check(r, id, i)?.status;

test("verified: a stranger with its own spending pays the subject over x402", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200, { feePayer: FACILITATOR });
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(r.verdict, "verified");
  assert.equal(r.verifiedTinybars, HBAR / 10);
  assert.deepEqual(r.payments[0].payers, [STRANGER], "the facilitator paying the fee is not a payer");
  assert.equal(r.provisionalUntil, null, "the 30-day window closed long ago in this world");
});

test("verified inside the round-trip window is marked provisional with a date", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 1_999_999_000);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(r.verdict, "verified");
  assert.ok(r.provisionalUntil && r.provisionalUntil > "2033-", r.provisionalUntil ?? "null");
  assert.match(check(r, "C4")!.reason, /window open until/);
});

test("faucet wallet that only pays the subject: unverified, not verified", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6100";
  l.pay(FAUCET, sock, 10 * HBAR, 150);
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "unknown");
  assert.equal(r.verdict, "unverified");
  assert.equal(r.verifiedTinybars, 0);
});

test("faucet wallet whose only other spending is tiny or to the subject's friends does not count", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6101", friend = "0.0.6102";
  l.pay(FAUCET, sock, 10 * HBAR, 140);
  l.pay(SUBJECT, friend, HBAR, 141); // subject pays a friend
  l.pay(sock, friend, HBAR, 150); // sock pays the subject's friend: not independent
  l.pay(sock, "0.0.8003", HBAR / 5, 151); // one real independent payment: one is not enough
  l.pay(sock, "0.0.8004", 1, 152); // dust: below the threshold
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
});

test("money only from the faucet straight to the subject fails C2", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(FAUCET, SUBJECT, HBAR, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C2"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("C1: not found is unknown (indexing lag), failed or not to the subject is fail", async () => {
  const { l, opt, sign } = world();
  const missing = await verifyRevenue(l, sign(["0.0.1@1.1"]), opt);
  assert.equal(status(missing, "C1"), "unknown");
  assert.equal(missing.verdict, "unverified");
  const failed = l.pay(STRANGER, SUBJECT, 5, 200, { result: "INSUFFICIENT_PAYER_BALANCE" });
  assert.equal(status(await verifyRevenue(l, sign([failed]), opt), "C1"), "fail");
  const elsewhere = l.pay(STRANGER, "0.0.7777", 5, 210);
  assert.equal((await verifyRevenue(l, sign([elsewhere]), opt)).verdict, "rejected");
});

test("C3 fails: the subject funded the payer one hop back", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6002";
  l.pay(SUBJECT, sock, HBAR / 2, 150);
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("C3 fails: two hops back through a middle account", async () => {
  const { l, opt, sign } = world();
  const mid = "0.0.6003", sock = "0.0.6004";
  l.pay(SUBJECT, mid, HBAR, 140);
  l.pay(mid, sock, HBAR / 2, 150);
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "fail");
  assert.match(check(r, "C3")!.reason, /2 hops/);
});

test("C3 fails when the subject is a minor co-sender of the payer's funding", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6010";
  l.payMany([[STRANGER, 9 * HBAR], [SUBJECT, HBAR / 2]], sock, 150);
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C3"), "fail");
});

test("C3 fails when the subject funded the payer with an HTS token", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6020";
  l.pay(FAUCET, sock, HBAR, 140);
  l.payToken("0.0.429274", SUBJECT, sock, 5_000_000, 150);
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C3"), "fail");
});

test("C3 fails when payer and subject share one public key", async () => {
  const { l, opt, sign, key } = world();
  l.keys.set(STRANGER, { type: "ECDSA_SECP256K1", key: key.publicKey.toStringRaw() });
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "fail");
  assert.match(check(r, "C3")!.reason, /same public key/);
});

test("a second, smaller sender in the payment is checked too", async () => {
  const { l, opt, sign } = world();
  const q = "0.0.6030";
  l.pay(SUBJECT, q, 5 * HBAR, 150); // subject funds Q
  const p = l.payMany([[STRANGER, 100_000], [q, 99_999]], SUBJECT, 200);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.deepEqual(r.payments[0].payers.sort(), [STRANGER, q].sort());
  assert.equal(status(r, "C3"), "fail");
  assert.equal(r.verdict, "rejected");
  assert.equal(r.verifiedTinybars, 0);
});

test("C3 looks only at funding before the payment; money sent later is C4's job", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  l.pay(SUBJECT, STRANGER, 1_000, 300);
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(status(r, "C3"), "pass");
  assert.equal(status(r, "C4"), "fail");
});

test("an account that paid only the network fee of a funding transfer did not fund the payer", async () => {
  const { l, opt, sign } = world();
  const payer = "0.0.6013";
  l.pay(STRANGER, payer, HBAR / 2, 150, { feePayer: SUBJECT }); // subject relayed it, like an x402 facilitator
  const p = l.pay(payer, SUBJECT, HBAR / 10, 200);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C3"), "pass");
});

test("a fee payer that also slips value in is a sender", async () => {
  const { l, opt, sign } = world();
  const payer = "0.0.6014";
  // Subject pays the fee and quietly adds 500 tinybars, staying under the fee size; the stranger pays the rest.
  l.txs.push({
    id: "0.0.5001-150-000000999", consensus: "150.000000999", result: "SUCCESS", name: "CRYPTOTRANSFER",
    transfers: [{ account: SUBJECT, amount: -900 }, { account: STRANGER, amount: -HBAR / 2 }, { account: payer, amount: HBAR / 2 + 500 }, { account: "0.0.3", amount: 400 }],
    tokenTransfers: [], feePayer: SUBJECT, fee: 1000,
  });
  l.created.set(payer, "149.0");
  const p = l.pay(payer, SUBJECT, HBAR / 10, 200);
  assert.equal(status(await verifyRevenue(l, sign([p]), opt), "C3"), "fail");
});

test("C4 fails: the subject pays the payer back, directly, via a middle account, or in a token", async () => {
  for (const back of ["direct", "middle", "cosender", "token"] as const) {
    const { l, opt, sign } = world();
    const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
    if (back === "direct") l.pay(SUBJECT, STRANGER, HBAR / 20, 260);
    if (back === "middle") { l.pay(SUBJECT, "0.0.6011", HBAR / 20, 250); l.pay("0.0.6011", STRANGER, HBAR / 25, 260); }
    if (back === "cosender") l.payMany([["0.0.6012", HBAR / 2], [SUBJECT, 1_000_000]], STRANGER, 250);
    if (back === "token") l.payToken("0.0.429274", SUBJECT, STRANGER, 1_000_000, 250);
    const r = await verifyRevenue(l, sign([p]), opt);
    assert.equal(status(r, "C4"), "fail", back);
    assert.equal(r.verdict, "rejected", back);
  }
});

test("C5 fails on a wrong signature; an unsupported key type is unknown", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  const other = PrivateKey.generateECDSA();
  const base = { subject: SUBJECT, payments: [p], project: "x" };
  const forged = { ...base, signature: Buffer.from(other.sign(Buffer.from(consentMessage(base)))).toString("hex") };
  assert.equal((await verifyRevenue(l, forged, opt)).signature.status, "fail");
  const signedOther = { ...sign(["0.0.1@1.1"]), payments: [p] };
  assert.equal((await verifyRevenue(l, signedOther, opt)).verdict, "rejected");
  l.keys.set(SUBJECT, { type: "ProtobufEncoded", key: "abcd" });
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(r.signature.status, "unknown");
  assert.equal(r.verdict, "unverified");
});

test("C6 fails: PaidBy's own accounts never count as revenue", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), { ...opt, ownAccounts: new Set([STRANGER]) });
  assert.equal(status(r, "C6"), "fail");
  assert.equal(r.verdict, "rejected");
});

test("history too long or too wide to walk gives unknown, never pass", async () => {
  const { l, opt, sign } = world();
  const busy = "0.0.6005";
  for (let i = 0; i < 12; i++) l.pay(`0.0.${7000 + i}`, busy, 1_000, 120 + i);
  const p = l.pay(busy, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), opt); // 12 funders > maxFanout 10
  assert.equal(status(r, "C3"), "unknown");
  assert.equal(r.verdict, "unverified");
  assert.equal(r.verifiedTinybars, 0);
});

test("running out of mirror node budget gives unknown, not an error", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  l.debits = async () => { throw new BudgetExceeded("more than 120 mirror node calls"); };
  const r = await verifyRevenue(l, sign([p]), opt);
  assert.equal(r.verdict, "unverified");
  assert.match(r.payments[0].checks[0].reason, /check stopped/);
});

test("the same payment written two ways counts once", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200, { feePayer: FACILITATOR });
  const [acc, rest] = p.split("@");
  const [sec, nanos] = rest.split(".");
  const r = await verifyRevenue(l, sign([p, `${acc}-${sec}-${Number(nanos)}`]), opt);
  assert.equal(r.verdict, "verified");
  assert.equal(r.payments.length, 1);
  assert.equal(r.verifiedTinybars, HBAR / 10);
});

test("independent spending counts only the payer's own money", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6200";
  l.pay(FAUCET, sock, HBAR, 140);
  // One transfer pays two recipients 0.2 HBAR each, but the sock puts in only 0.01 HBAR; a stranger pays the rest.
  l.txs.push({
    id: "0.0.6200-150-000000777", consensus: "150.000000777", result: "SUCCESS", name: "CRYPTOTRANSFER",
    transfers: [{ account: sock, amount: -HBAR / 100 }, { account: "0.0.6201", amount: -(HBAR * 2) / 5 + HBAR / 100 }, { account: "0.0.8010", amount: HBAR / 5 }, { account: "0.0.8011", amount: HBAR / 5 }],
    tokenTransfers: [], feePayer: sock, fee: 0,
  });
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
});

test("a co-sender's money cannot make the payer look independent", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6300", friend = "0.0.6302";
  l.pay(FAUCET, sock, HBAR * 2, 140);
  l.pay(SUBJECT, friend, HBAR / 5, 130);
  // The sock sends 1 HBAR to the subject's friend; in the same transfer a stranger pays two other accounts.
  // The sock's debit is large, but none of its own money reaches the two recipients.
  l.txs.push({
    id: "0.0.6300-150-000000888", consensus: "150.000000888", result: "SUCCESS", name: "CRYPTOTRANSFER",
    transfers: [{ account: sock, amount: -HBAR }, { account: friend, amount: HBAR }, { account: "0.0.6301", amount: -(HBAR * 2) / 5 }, { account: "0.0.8020", amount: HBAR / 5 }, { account: "0.0.8021", amount: HBAR / 5 }],
    tokenTransfers: [], feePayer: sock, fee: 0,
  });
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
});

test("a transfer with two senders is not counted even if the payer's share would cover it", async () => {
  const { l, opt, sign } = world();
  const sock = "0.0.6400";
  l.pay(FAUCET, sock, HBAR, 140);
  l.txs.push({
    id: "0.0.6400-150-000000999", consensus: "150.000000999", result: "SUCCESS", name: "CRYPTOTRANSFER",
    transfers: [{ account: sock, amount: -HBAR / 5 }, { account: "0.0.6401", amount: -HBAR / 5 }, { account: "0.0.8030", amount: HBAR / 5 }, { account: "0.0.8031", amount: HBAR / 5 }],
    tokenTransfers: [], feePayer: sock, fee: 0,
  });
  const p = l.pay(sock, SUBJECT, HBAR / 10, 200);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
});

test("one wallet that funds both the subject and the payer is not an outside customer", async () => {
  // Two shapes: T funds both directly; T funds the payer through F. (T funding the subject through U is a
  // documented limit: one exchange paying two customers looks the same.)
  const shapes: ((l: FakeLedger, t: string, b: string) => void)[] = [
    (l, t, b) => { l.pay(t, SUBJECT, 10 * HBAR, 120); l.pay(t, b, 10 * HBAR, 130); },
    (l, t, b) => { l.pay(t, SUBJECT, 10 * HBAR, 120); l.pay(t, "0.0.4502", 10 * HBAR, 125); l.pay("0.0.4502", b, 5 * HBAR, 130); },
  ];
  for (const [i, shape] of shapes.entries()) {
    const { l, opt, sign } = world();
    const t = "0.0.4500", b = "0.0.6500";
    l.pay(STRANGER, t, HBAR, 115); // T looks like an ordinary funded wallet
    shape(l, t, b);
    const p = l.pay(b, SUBJECT, 5 * HBAR, 200);
    const r = await verifyRevenue(l, sign([p]), opt);
    assert.equal(r.verdict, "unverified", `shape ${i}`);
    assert.equal(status(r, "C3"), "unknown", `shape ${i}`);
  }
});

test("a faucet wallet one hop back needs independent spending too", async () => {
  const { l, opt, sign } = world();
  const f = "0.0.4600", b = "0.0.6600";
  l.pay(FAUCET, f, 10 * HBAR, 110);
  l.pay(f, b, 5 * HBAR, 120);
  const p = l.pay(b, SUBJECT, HBAR, 200);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
  // Once that funder has paid two other accounts on its own, the payer passes.
  l.pay(f, "0.0.8040", HBAR / 5, 130);
  // The payer itself does not count as one of the funder's other recipients.
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified");
  l.pay(f, "0.0.8041", HBAR / 5, 140);
  assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "verified");
});

test("dust from a real wallet or money sent round through the payer does not lift the faucet rule", async () => {
  {
    const { l, opt, sign } = world();
    const f = "0.0.4700", b = "0.0.6700";
    l.pay(FAUCET, f, 10 * HBAR, 110);
    l.pay(f, b, 5 * HBAR, 120);
    l.pay(STRANGER, b, 1, 125); // one tinybar from an established wallet
    const p = l.pay(b, SUBJECT, HBAR, 200);
    assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified", "dust");
  }
  {
    const { l, opt, sign } = world();
    const f = "0.0.4710", b = "0.0.6710";
    l.pay(FAUCET, b, 10 * HBAR, 110);
    l.pay(b, f, 5 * HBAR, 120);
    l.pay(f, b, 4 * HBAR, 130); // F looks funded by a real wallet, but that wallet is the payer
    const p = l.pay(b, SUBJECT, HBAR, 200);
    assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "unverified", "loop");
  }
});

test("honest customers of a busy project are not held back by the common-funder check", async () => {
  // A successful project: more than 100 incoming payments before this one.
  {
    const { l, opt, sign } = world();
    for (let i = 0; i < 101; i++) l.pay(`0.0.${20000 + i}`, SUBJECT, HBAR / 100, 150 + i); // 101 other customers
    const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 300);
    const r = await verifyRevenue(l, sign([p]), opt);
    assert.equal(r.verdict, "verified", "busy subject");
    assert.match(r.meaning, /Not proof/);
  }
  // One exchange funded two different customers; the first already paid the subject.
  {
    const { l, opt, sign } = world();
    const x = "0.0.7100", c = "0.0.6300", b = "0.0.6200";
    l.pay(STRANGER, x, 5 * HBAR, 112);
    l.pay(x, c, HBAR, 113);
    l.pay(c, SUBJECT, HBAR / 10, 114);
    l.pay(x, b, HBAR, 115);
    const p = l.pay(b, SUBJECT, HBAR / 10, 200);
    assert.equal((await verifyRevenue(l, sign([p]), opt)).verdict, "verified", "shared exchange");
  }
});

test("a cut-off spending history is unknown, not independent", async () => {
  const { l, opt, sign } = world();
  const p = l.pay(STRANGER, SUBJECT, HBAR / 10, 200);
  const r = await verifyRevenue(l, sign([p]), { ...opt, fundingLimit: 2 }); // stranger made 2 payments + more history
  assert.notEqual(r.verdict, "verified");
});

test("NFT transfers from the mirror node count as value", () => {
  const tx = fromMirror({
    transaction_id: "0.0.5001-150-000000001", consensus_timestamp: "150.000000001", result: "SUCCESS", name: "CRYPTOTRANSFER",
    transfers: [{ account: "0.0.5001", amount: -1000 }, { account: "0.0.3", amount: 1000 }], charged_tx_fee: 1000,
    nft_transfers: [{ token_id: "0.0.900", sender_account_id: "0.0.5001", receiver_account_id: "0.0.6001", serial_number: 7 }],
  });
  assert.deepEqual(tx.tokenTransfers.map((t) => [t.account, t.amount]), [["0.0.5001", -1], ["0.0.6001", 1]]);
});
