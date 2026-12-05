// Subject-agent side: calls POST /verify, gets 402, pays over x402, checks the settlement on the mirror node.
// Usage: npm run pay-demo -- <payment tx id> [more tx ids]
//   REPLAY_CHECK=1 also resends the same signed payment and expects 409.
//   tx id format: 0.0.<payer>@<seconds>.<nanos>, an incoming payment the subject wants verified.
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import { ENS_PARENT, NETWORK, PORT, loadKey } from "../src/config.js";
import { accountIdByEvm, mirrorGet } from "../src/mirror.js";
import { consentMessage } from "../src/checks.js";
import { checkReceipt, PAIDBY_ACCOUNT, PAIDBY_TOPIC } from "../src/hcs.js";
import { readTexts } from "../src/ens.js";

// Hard cap the demo client will ever pay for one call: 0.2 HBAR. Not tied to the server's price on purpose.
const MAX_TINYBARS = "20000000";

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

const payments = process.argv.slice(2);
if (payments.length === 0) fail("give at least one payment tx id, e.g. npm run pay-demo -- 0.0.123@1796327334.101855094");

// PAIDBY_URL=ens finds the endpoint the way an outside agent would: from the paidby.api record of paidby.eth.
let url = process.env.PAIDBY_URL ?? `http://localhost:${PORT}/verify`;
if (url === "ens") {
  url = (await readTexts(ENS_PARENT, ["paidby.api"]))["paidby.api"] ?? "";
  if (!/^https:\/\//.test(url)) fail(`${ENS_PARENT} has no https paidby.api record`);
  console.log(`endpoint from ${ENS_PARENT}: ${url}`);
}
const project = process.env.PROJECT_URL ?? "https://github.com/DmitriyTopka/paidby";
const k = loadKey("demo-subject");
const subject = await accountIdByEvm(k.evm);

const signer = createClientHederaSigner(subject, PrivateKey.fromStringECDSA(k.key), { network: NETWORK });
const client = x402Client.fromConfig({
  schemes: [{ network: "hedera:*", client: new ExactHederaScheme(signer) }],
  spendControls: { allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: MAX_TINYBARS }] },
});

// Check C5: the subject signs the consent text with its own account key.
const privateKey = PrivateKey.fromStringECDSA(k.key);
// Optional ENS name of the subject (AGENT_NAME=11553308.paidby.eth): its hedera.account must be the subject, and the
// name is part of the signed consent.
const name = process.env.AGENT_NAME;
const named = name ? { name } : {};
const signature = Buffer.from(privateKey.sign(Buffer.from(consentMessage({ subject, payments, project, ...named }), "utf8"))).toString("hex");
// IDEMPOTENCY_KEY=<any id>: run twice with the same key; the second run gets the stored answer and pays nothing.
const idem = process.env.IDEMPOTENCY_KEY;
const init = { method: "POST", headers: { "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, body: JSON.stringify({ subject, payments, project, signature, ...named }) };

const unpaid = await fetch(url, init);
console.log("without payment:", unpaid.status);
if (unpaid.status === 200 && unpaid.headers.get("idempotent-replayed") === "true") {
  console.log(`same Idempotency-Key: stored answer returned, no new payment asked for\n${await unpaid.text()}`);
  process.exit(0);
}
if (unpaid.status !== 402) fail(`expected 402 without payment, got ${unpaid.status}`);

// Remember the signed payment header so REPLAY_CHECK can send it again.
let paymentHeader: string | null = null;
const recordingFetch: typeof fetch = async (input, reqInit) => {
  const h = new Headers(reqInit?.headers ?? (input instanceof Request ? input.headers : undefined));
  paymentHeader = h.get("payment-signature") ?? paymentHeader;
  return fetch(input, reqInit);
};
const paid = await wrapFetchWithPayment(recordingFetch, client)(url, init);
const text = await paid.text();
console.log("with payment:", paid.status, text);
if (paid.status !== 200) fail(`expected 200 after payment, got ${paid.status}`);

const h = paid.headers.get("payment-response") ?? paid.headers.get("x-payment-response");
if (!h) fail("no settlement header in the response");
const s = decodePaymentResponseHeader(h) as { transaction: string; payer: string; success: boolean };
console.log("settlement:", JSON.stringify(s));
if (!s.success) fail("facilitator reported success=false");

// The receipt in PaidBy's HCS topic must hash to exactly the report we got.
const report = JSON.parse(text) as Record<string, unknown>;
for (let i = 0; ; i++) {
  await new Promise((r) => setTimeout(r, 3000));
  const problem = await checkReceipt(report, (p) => mirrorGet(p), { topic: PAIDBY_TOPIC, writer: PAIDBY_ACCOUNT });
  if (!problem) { console.log("receipt: matches the report", JSON.stringify(report.receipt)); break; }
  if (i >= 9 || !problem.includes("not on the mirror node")) fail(`receipt: ${problem}`);
}

if (process.env.REPLAY_CHECK) {
  if (!paymentHeader) fail("did not capture the payment header");
  const again = await fetch(url, { ...init, headers: { ...init.headers, "payment-signature": paymentHeader } });
  console.log("same payment again:", again.status, await again.text());
  if (again.status !== 409) fail(`expected 409 for a reused payment, got ${again.status}`);
}

// Mirror node needs a few seconds; tx id 0.0.X@sec.nanos becomes 0.0.X-sec-nanos.
const mirrorId = s.transaction.replace("@", "-").replace(/\.(\d+)$/, "-$1");
for (let i = 0; i < 15; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const t = await mirrorGet<{ transactions: { result: string; consensus_timestamp: string }[] }>(`/transactions/${mirrorId}`);
  const tx = t?.transactions?.[0];
  if (tx) {
    console.log("mirror:", tx.result, "consensus", tx.consensus_timestamp);
    console.log(`HashScan: https://hashscan.io/testnet/transaction/${tx.consensus_timestamp}`);
    if (tx.result !== "SUCCESS") fail(`mirror node result ${tx.result}`);
    process.exit(0);
  }
}
fail(`mirror node did not show ${mirrorId} within 30 s`);
