import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeFunctionData, type PublicClient } from "viem";
import { loadSepoliaKey } from "../src/config.js";
import {
  checkNameForSubject, decodeReceipt, dnsEncode, ensAbi, fetchReceipt, findMismatches, labelFromAccount, parseReceiptRef,
  pinnedFromParent, readTexts, recordsFromReceipt, scrubRpc, setTextCalls, splitSubname, subnameFor, type MirrorMessage,
} from "../src/ens.js";

const PAIDBY = "0.0.11553311";
const TOPIC = "0.0.11742531";
const PARENT_RECORDS = { url: "https://github.com/DmitriyTopka/paidby", description: "d", "hedera.account": PAIDBY, "hedera.topic": TOPIC };
// Current receipt format: payments as {id, c}.
const receiptJson = {
  v: 1, kind: "paidby.receipt", subject: "0.0.11553308", verdict: "rejected",
  payments: [{ id: "0.0.11553311@1796328613.325475764", c: "ppffff" }],
  signature: "pass", fee: "10000000", paidWith: "0.0.11553308@1796460040.000000001", at: "2026-12-05T08:40:52.273Z",
  reportSha256: "b29e9aa2b05c2dec12af8b6c8a45db3239fed11d6b8b2dd788bb87ba64431483",
};
const raw = (text: string, payer = PAIDBY, extra: Partial<MirrorMessage> = {}): MirrorMessage => ({
  message: Buffer.from(text).toString("base64"), payer_account_id: payer, topic_id: TOPIC, sequence_number: 2, ...extra,
});
const msg = (body: object, payer = PAIDBY, extra: Partial<MirrorMessage> = {}) => raw(JSON.stringify(body), payer, extra);
const ref = { topic: TOPIC, sequence: 2 };
const NAME = "11553308.paidby.eth";

test("ens: label comes from the Hedera account number", () => {
  assert.equal(labelFromAccount("0.0.11553308"), "11553308");
  assert.equal(subnameFor("0.0.11553308", "paidby.eth"), NAME);
  assert.throws(() => labelFromAccount("1.2.3"));
  assert.throws(() => labelFromAccount("0.0.abc"));
  assert.throws(() => labelFromAccount("0xabc"));
  assert.throws(() => labelFromAccount("0.0.0"));
});

test("ens: receipt reference parses from topic#seq or two arguments", () => {
  assert.deepEqual(parseReceiptRef(`${TOPIC}#2`), ref);
  assert.deepEqual(parseReceiptRef(TOPIC, "2"), ref);
  assert.throws(() => parseReceiptRef(`${TOPIC}#0`));
  assert.throws(() => parseReceiptRef("topic#2"));
});

test("ens: records are copied from the on-chain receipt (current format)", async () => {
  const r = await fetchReceipt(ref, async (p) => (p === `/topics/${TOPIC}/messages/2` ? msg(receiptJson) : null));
  assert.equal(r.writer, PAIDBY);
  assert.deepEqual(recordsFromReceipt(r), {
    "hedera.account": "0.0.11553308",
    "paidby.verdict": "rejected",
    "paidby.receipt": `${TOPIC}#2`,
    "paidby.reportSha256": receiptJson.reportSha256,
    "paidby.checkedAt": "2026-12-05T08:40:52.273Z",
  });
});

test("ens: old receipts with payments as {id, checks} are still accepted", () => {
  const { paidWith: _p, ...rest } = receiptJson;
  const old = { ...rest, payments: [{ id: "0.0.11553311@1796328613.325475764", checks: "C1:pass C2:pass C3:fail C4:fail C6:fail" }] };
  assert.equal(recordsFromReceipt(decodeReceipt(ref, msg(old)))["paidby.verdict"], "rejected");
});

test("ens: decodeReceipt refuses anything that is not a well-formed PaidBy receipt", async () => {
  assert.throws(() => decodeReceipt(ref, raw("{not json")), /is not JSON/);
  assert.throws(() => decodeReceipt(ref, raw("42")), /not a JSON object/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, v: 2 })), /version 2/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, v: undefined })), /version/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, kind: "paidby.books" })), /not a paidby.receipt/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, verdict: "great" })), /unknown verdict/);
  for (const f of ["subject", "verdict", "reportSha256", "at"]) {
    assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, [f]: undefined })), new RegExp(`has no "${f}"`));
  }
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, reportSha256: "xyz" })), /malformed reportSha256/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, subject: "0.0.alice" })), /not a Hedera/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, payments: [] })), /no payments/);
  assert.throws(() => decodeReceipt(ref, msg({ ...receiptJson, payments: [{ id: "x" }] })), /malformed payment/);
  assert.throws(() => decodeReceipt(ref, msg(receiptJson, PAIDBY, { topic_id: "0.0.999" })), /topic 0.0.999/);
  assert.throws(() => decodeReceipt(ref, msg(receiptJson, PAIDBY, { sequence_number: 3 })), /#3/);
  await assert.rejects(fetchReceipt(ref, async () => null), /not on the mirror node/);
});

test("ens: matching records give no mismatches", () => {
  const r = decodeReceipt(ref, msg(receiptJson));
  assert.deepEqual(findMismatches(NAME, recordsFromReceipt(r), r, PARENT_RECORDS, "paidby.eth"), []);
});

test("ens: a changed verdict or hash, a foreign writer and a wrong name are all reported", () => {
  const r = decodeReceipt(ref, msg(receiptJson));
  const good = recordsFromReceipt(r);
  const p1 = findMismatches(NAME, { ...good, "paidby.verdict": "verified" }, r, PARENT_RECORDS, "paidby.eth");
  assert.equal(p1.length, 1);
  assert.match(p1[0]!, /paidby.verdict/);
  assert.match(findMismatches(NAME, { ...good, "paidby.reportSha256": "0".repeat(64) }, r, PARENT_RECORDS, "paidby.eth").join("\n"), /reportSha256/);
  const forged = decodeReceipt(ref, msg(receiptJson, "0.0.999"));
  assert.match(findMismatches(NAME, good, forged, PARENT_RECORDS, "paidby.eth").join("\n"), /not by PaidBy/);
  assert.match(findMismatches("42.paidby.eth", good, r, PARENT_RECORDS, "paidby.eth").join("\n"), /does not belong/);
});

test("ens: the topic guard always runs; a receipt in another topic or a parent without topic fails", () => {
  const other = decodeReceipt({ topic: "0.0.555", sequence: 2 }, msg(receiptJson, PAIDBY, { topic_id: "0.0.555" }));
  const recs = recordsFromReceipt(other);
  assert.match(findMismatches(NAME, recs, other, PARENT_RECORDS, "paidby.eth").join("\n"), /not PaidBy's topic/);
  const r = decodeReceipt(ref, msg(receiptJson));
  assert.match(findMismatches(NAME, recordsFromReceipt(r), r, { ...PARENT_RECORDS, "hedera.topic": "" }, "paidby.eth").join("\n"), /no hedera.topic/);
  assert.match(findMismatches(NAME, recordsFromReceipt(r), r, { ...PARENT_RECORDS, "hedera.account": "" }, "paidby.eth").join("\n"), /no hedera.account/);
  assert.throws(() => pinnedFromParent({ "hedera.account": PAIDBY }), /no hedera.topic/);
  assert.deepEqual(pinnedFromParent(PARENT_RECORDS), { account: PAIDBY, topic: TOPIC });
});

test("ens: ens-check names are pinned to the parent", () => {
  assert.deepEqual(splitSubname(NAME, "paidby.eth"), { name: NAME, label: "11553308", parent: "paidby.eth" });
  assert.throws(() => splitSubname("11553308.evil.eth", "paidby.eth"), /must be a subname of paidby.eth/);
  assert.throws(() => splitSubname("11553308.notpaidby.eth", "paidby.eth"), /must be a subname of paidby.eth/);
  assert.throws(() => splitSubname("paidby.eth", "paidby.eth"), /subname of paidby.eth/);
  assert.throws(() => splitSubname("a.11553308.paidby.eth", "paidby.eth"), /direct subname/);
});

test("ens: setText calls cover only changed records and use the DNS-encoded name", () => {
  const want = { a: "1", b: "2" };
  assert.equal(setTextCalls("x.paidby.eth", want).length, 2);
  const calls = setTextCalls("x.paidby.eth", want, { a: "1", b: "old" });
  assert.equal(calls.length, 1);
  const d = decodeFunctionData({ abi: ensAbi.resolver, data: calls[0]! });
  assert.equal(d.functionName, "setText");
  assert.deepEqual(d.args, [dnsEncode("x.paidby.eth"), "b", "2"]);
  assert.equal(dnsEncode("x.paidby.eth"), "0x01780670616964627903657468" + "00");
});

test("ens: the RPC URL never shows up in error text", () => {
  const url = "https://sepolia.example/v2/SECRETKEY123";
  assert.equal(scrubRpc(`HTTP request failed. URL: ${url} status 500`, url), "HTTP request failed. URL: <SEPOLIA_RPC_URL> status 500");
  assert.equal(scrubRpc(`url ${url}`, `${url}/`), "url <SEPOLIA_RPC_URL>");
});

test("ens: /verify name check: matching record passes, others give 400, an ENS error gives 502", async () => {
  const subject = "0.0.11553308";
  const ok = await checkNameForSubject("Agent.eth", subject, async (n) => (n === "agent.eth" ? subject : ""));
  assert.deepEqual(ok, { ok: true, name: "agent.eth" });
  const wrong = await checkNameForSubject("agent.eth", subject, async () => "0.0.42");
  assert.equal(wrong.ok, false);
  assert.equal(!wrong.ok && wrong.status, 400);
  const unset = await checkNameForSubject("agent.eth", subject, async () => "");
  assert.equal(!unset.ok && unset.status, 400);
  assert.match(!unset.ok ? unset.error : "", /no hedera.account/);
  for (const bad of [42, "", "agent", "a".repeat(300)]) {
    const r = await checkNameForSubject(bad, subject, async () => subject);
    assert.equal(!r.ok && r.status, 400, String(bad).slice(0, 20));
  }
  const down = await checkNameForSubject("agent.eth", subject, async () => { throw new Error("HTTP request failed"); });
  assert.equal(!down.ok && down.status, 502);
});

test("config: loadSepoliaKey validates the file and never echoes its content", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paidby-sepolia-"));
  const write = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  // Test-only values: an obviously fake key and address.
  const fakeKey = "ab".repeat(32);
  const fakeAddr = `0x${"12".repeat(20)}`;
  try {
    assert.deepEqual(loadSepoliaKey(write("ok.json", JSON.stringify({ network: "sepolia", address: fakeAddr, privateKey: fakeKey }))),
      { address: fakeAddr, privateKey: `0x${fakeKey}` });
    const cases: [string, string, RegExp][] = [
      ["missing.json", "", /cannot read/],
      ["broken.json", `{"privateKey": "${fakeKey}"`, /cannot read/],
      ["noaddr.json", JSON.stringify({ privateKey: fakeKey }), /no valid "address"/],
      ["badaddr.json", JSON.stringify({ address: "0x12", privateKey: fakeKey }), /no valid "address"/],
      ["nokey.json", JSON.stringify({ address: fakeAddr }), /no valid "privateKey"/],
      ["shortkey.json", JSON.stringify({ address: fakeAddr, privateKey: "abcd" }), /no valid "privateKey"/],
    ];
    for (const [file, text, re] of cases) {
      const f = file === "missing.json" ? path.join(dir, file) : write(file, text);
      assert.throws(() => loadSepoliaKey(f), (e: Error) => re.test(e.message) && !e.message.includes(fakeKey), file);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ens: readTexts fails closed on an RPC error and keeps the RPC URL out of the message", async () => {
  const url = "https://sepolia.example/v2/SECRETKEY123";
  const down = { getEnsText: async () => { throw new Error(`HTTP request failed. URL: ${url}`); } } as unknown as PublicClient;
  await assert.rejects(readTexts("paidby.eth", ["hedera.topic"], down), (e: Error) => /cannot read "hedera.topic"/.test(e.message));
  const unset = { getEnsText: async ({ key }: { key: string }) => (key === "url" ? "u" : null) } as unknown as PublicClient;
  assert.deepEqual(await readTexts("paidby.eth", ["url", "hedera.topic"], unset), { url: "u", "hedera.topic": "" });
});

test("ens: a receipt whose request the subject did not sign (C5 fail) is reported and never counts", () => {
  const unsigned = decodeReceipt(ref, msg({ ...receiptJson, signature: "fail" }));
  const p = findMismatches(NAME, recordsFromReceipt(unsigned), unsigned, PARENT_RECORDS, "paidby.eth");
  assert.match(p.join("\n"), /not signed by the subject/);
});
