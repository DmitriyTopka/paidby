// PaidBy HTTP service. POST /verify is sold over x402 (Hedera testnet, Blocky402 facilitator).
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { FACILITATOR, FEE_TINYBARS, NETWORK, PORT, loadAddress, loadKey, ownAccountAddresses } from "./config.js";
import { accountIdByEvm } from "./mirror.js";
import { ReplayGuard, paymentKey } from "./replay.js";
import { MirrorLedger, mirrorTxId } from "./ledger.js";
import { consentMessage, DEFAULT_OPTIONS, verifyRevenue, type VerifyInput } from "./checks.js";
import { buildReceipt, hashscanTopic, openNotary, type Notary } from "./hcs.js";
import { readBooks } from "./books.js";

const paidbyAccount = await accountIdByEvm(loadAddress("service"));
// Check C6: accounts that belong to PaidBy never count as outside revenue.
const ownAccounts = new Set<string>([paidbyAccount, ...(process.env.PAIDBY_OWN_ACCOUNTS ?? "").split(",").filter(Boolean)]);
for (const evm of ownAccountAddresses()) ownAccounts.add(await accountIdByEvm(evm));

// Receipts go to PaidBy's HCS topic. If the topic cannot be opened the service still answers, and each
// report says that no receipt was written.
let notary: Notary | null = null;
try {
  notary = await openNotary(paidbyAccount, loadKey("service").key, process.env.PAIDBY_TOPIC_FILE ?? "data/topic.txt");
  console.log(`receipts topic ${notary.topic}`);
} catch (e) {
  console.error(`no HCS receipts: ${(e as Error).message.slice(0, 200)}`);
}

const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }));
x402.register("hedera:*", new ExactHederaScheme());

const app = express();
app.use(express.json());

const replay = new ReplayGuard(process.env.PAIDBY_REPLAY_FILE ?? "data/used-payments.txt");

app.get("/health", (_req, res) => {
  res.json({
    ok: true, service: "paidby", account: paidbyAccount, network: NETWORK, feeTinybars: FEE_TINYBARS,
    receiptsTopic: notary?.topic ?? null, receiptsLink: notary ? hashscanTopic(notary.topic) : null,
  });
});

// PaidBy's own books, computed from the ledger. Free, so anyone can check our numbers; cached for a minute so
// the endpoint cannot be used to flood the public mirror node.
let booksCache: { at: number; value: unknown } | null = null;
app.get("/books", async (_req, res) => {
  try {
    if (!booksCache || Date.now() - booksCache.at > 60_000) {
      booksCache = { at: Date.now(), value: await readBooks(new MirrorLedger(), paidbyAccount, ownAccounts, `${Math.floor(Date.now() / 1000)}.0`) };
    }
    res.json(booksCache.value);
  } catch (e) {
    res.status(502).json({ error: "mirror node unavailable", detail: String((e as Error).message).slice(0, 200) });
  }
});

app.use(
  paymentMiddleware(
    {
      "POST /verify": {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: paidbyAccount,
          price: { asset: "0.0.0", amount: FEE_TINYBARS },
        },
        description: "PaidBy: verify that an agent's revenue came from outside counterparties",
      },
    },
    x402,
  ),
);

const ACCOUNT = /^0\.0\.\d{1,12}$/;
const MAX_PAYMENTS = 10;

/** Returns the parsed request, or an error message. Runs before the payment is claimed. */
function parseVerify(body: unknown): VerifyInput | string {
  const b = (body ?? {}) as Partial<Record<keyof VerifyInput, unknown>>;
  if (typeof b.subject !== "string" || !ACCOUNT.test(b.subject)) return "subject must be a Hedera account id like 0.0.1234";
  if (!Array.isArray(b.payments) || b.payments.length === 0 || b.payments.length > MAX_PAYMENTS) return `payments must list 1-${MAX_PAYMENTS} transaction ids`;
  const payments: string[] = [];
  for (const p of b.payments) {
    if (typeof p !== "string") return "each payment must be a transaction id string";
    try { mirrorTxId(p); } catch { return `not a Hedera transaction id: ${p.slice(0, 80)}`; }
    payments.push(p);
  }
  if (typeof b.project !== "string" || b.project.length === 0 || b.project.length > 200) return "project must be a link to the project, up to 200 characters";
  if (typeof b.signature !== "string" || !/^[0-9a-fA-F]{128,144}$/.test(b.signature)) return "signature must be the hex signature of the consent message (POST /consent shows the text)";
  return { subject: b.subject, payments, project: b.project, signature: b.signature };
}

// Shows a client the exact text to sign for check C5.
app.post("/consent", (req, res) => {
  const b = (req.body ?? {}) as { subject?: string; payments?: string[]; project?: string };
  if (typeof b.subject !== "string" || !Array.isArray(b.payments) || typeof b.project !== "string") {
    res.status(400).json({ error: "send subject, payments and project" });
    return;
  }
  res.json({ message: consentMessage({ subject: b.subject, payments: b.payments.map(String), project: b.project }) });
});

app.post("/verify", async (req, res) => {
  const input = parseVerify(req.body);
  if (typeof input === "string") {
    res.status(400).json({ error: input }); // >= 400: x402 cancels settlement, nothing is charged
    return;
  }
  // x402 has verified the payment before this handler runs; claim it so it buys only one verification.
  const key = paymentKey(req.header("payment-signature") ?? req.header("x-payment") ?? "");
  if (!key) {
    res.status(400).json({ error: "payment is not a Hedera transfer" });
    return;
  }
  let fresh: boolean;
  try {
    fresh = replay.claim(key);
  } catch {
    res.status(503).json({ error: "cannot record the payment right now; nothing was charged, sign a new payment and try again" });
    return;
  }
  if (!fresh) {
    res.status(409).json({ error: "this payment was already used; sign a new one" });
    return;
  }
  const ledger = new MirrorLedger();
  try {
    const report = await verifyRevenue(ledger, input, {
      ...DEFAULT_OPTIONS,
      ownAccounts,
      now: `${Math.floor(Date.now() / 1000)}.0`,
    });
    const checkedAt = new Date().toISOString();
    const body = { ...report, paidTo: paidbyAccount, feeTinybars: FEE_TINYBARS, mirrorCalls: ledger.calls, checkedAt };
    // The verdict is final before the receipt is written; a failed HCS write does not undo a paid answer.
    let receipt: object = { error: "receipts are off on this server" };
    if (notary) {
      try {
        receipt = await notary.post(buildReceipt({ report, feeTinybars: FEE_TINYBARS, checkedAt, body, paidWith: key }));
      } catch (e) {
        receipt = { error: `receipt not written: ${String((e as Error).message).slice(0, 200)}` };
      }
    }
    res.json({ ...body, receipt });
  } catch (e) {
    // The mirror node failed: no verdict, and a 502 makes x402 cancel the settlement. The payment was not
    // charged, so release it and let the client retry with the same one.
    replay.release(key);
    res.status(502).json({ error: "mirror node unavailable; nothing was charged, retry the same request", detail: String((e as Error).message).slice(0, 200) });
  }
});

app.listen(PORT, () => {
  console.log(`paidby on :${PORT}, account ${paidbyAccount}, fee ${FEE_TINYBARS} tinybars`);
});
