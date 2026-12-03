// Subject-agent side: calls POST /verify, gets 402, pays over x402, prints the settlement and a HashScan link.
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import { FEE_TINYBARS, NETWORK, PORT, loadKey } from "../src/config.js";
import { accountIdByEvm, mirrorGet } from "../src/mirror.js";

const url = process.env.PAIDBY_URL ?? `http://localhost:${PORT}/verify`;
const k = loadKey("demo-subject");
const subject = await accountIdByEvm(k.evm);

const signer = createClientHederaSigner(subject, PrivateKey.fromStringECDSA(k.key), { network: NETWORK });
const client = x402Client.fromConfig({
  schemes: [{ network: "hedera:*", client: new ExactHederaScheme(signer) }],
  spendControls: { allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: FEE_TINYBARS }] },
});

const body = JSON.stringify({ subject, payments: ["0.0.7162784@1795253117.516169532"], project: "TODO" });
const init = { method: "POST", headers: { "content-type": "application/json" }, body };

const unpaid = await fetch(url, init);
console.log("without payment:", unpaid.status);

const paid = await wrapFetchWithPayment(fetch, client)(url, init);
console.log("with payment:", paid.status, await paid.text());

const h = paid.headers.get("payment-response") ?? paid.headers.get("x-payment-response");
if (!h) { console.log("no settlement header"); process.exit(1); }
const s = decodePaymentResponseHeader(h) as { transaction: string; payer: string; success: boolean };
console.log("settlement:", JSON.stringify(s));

// Mirror node needs a few seconds; tx id 0.0.X@sec.nanos becomes 0.0.X-sec-nanos.
const mirrorId = s.transaction.replace("@", "-").replace(/\.(\d+)$/, "-$1");
for (let i = 0; i < 10; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const t = await mirrorGet<{ transactions: { result: string; consensus_timestamp: string }[] }>(`/transactions/${mirrorId}`);
  const tx = t?.transactions?.[0];
  if (tx) {
    console.log("mirror:", tx.result, "consensus", tx.consensus_timestamp);
    console.log(`HashScan: https://hashscan.io/testnet/transaction/${tx.consensus_timestamp}`);
    break;
  }
}
