// PaidBy HTTP service. POST /verify is sold over x402 (Hedera testnet, Blocky402 facilitator).
import fs from "node:fs";
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { ENS_PARENT, FACILITATOR, FEE_TINYBARS, NETWORK, PORT, loadAddress, loadKey, ownAccountAddresses, sepoliaKeyAvailable } from "./config.js";
import { accountIdByEvm, mirrorGet } from "./mirror.js";
import { ReplayGuard, paymentKey } from "./replay.js";
import { IdempotencyStore, idempotency } from "./idempotency.js";
import { MirrorLedger, mirrorTxId } from "./ledger.js";
import { consentMessage, DEFAULT_OPTIONS, verifyRevenue, type VerifyInput } from "./checks.js";
import { buildReceipt, hashscanTopic, openNotary, type Notary } from "./hcs.js";
import { readBooks } from "./books.js";
import { checkNameForSubject, ensAppLink, queuePublish, readTexts, safeError, subnameFor, type MirrorMessage } from "./ens.js";

const paidbyAccount = await accountIdByEvm(loadAddress("service"));
// Check C6: accounts that belong to PaidBy never count as outside revenue.
const ownAccounts = new Set<string>([paidbyAccount, ...(process.env.PAIDBY_OWN_ACCOUNTS ?? "").split(",").filter(Boolean)]);
for (const evm of ownAccountAddresses()) ownAccounts.add(await accountIdByEvm(evm));

// Receipts go to PaidBy's HCS topic. If the topic cannot be opened the service still answers, and each
// report says that no receipt was written.
// The topic must be the one PaidBy publishes in paidby.eth (hedera.topic); otherwise receipts stay off, so this
// server never writes receipts that clients pinned to paidby.eth would reject.
let notary: Notary | null = null;
const topicFile = process.env.PAIDBY_TOPIC_FILE ?? "data/topic.txt";
const configuredTopic = process.env.PAIDBY_TOPIC ?? (fs.existsSync(topicFile) ? fs.readFileSync(topicFile, "utf8").trim() : "");
let ensTopic = "";
try {
  ensTopic = (await readTexts(ENS_PARENT, ["hedera.topic"]))["hedera.topic"] ?? "";
} catch (e) {
  console.warn(`WARNING: cannot read hedera.topic of ${ENS_PARENT}: ${safeError(e)}`);
}
if (!ensTopic || ensTopic !== configuredTopic) {
  console.warn(`WARNING: receipts OFF. ${ENS_PARENT} hedera.topic is "${ensTopic}", this server is set to "${configuredTopic}" (${process.env.PAIDBY_TOPIC ? "PAIDBY_TOPIC" : topicFile}); they must match`);
} else {
  try {
    notary = await openNotary(paidbyAccount, loadKey("service").key, topicFile);
    console.log(`receipts topic ${notary.topic} (matches hedera.topic of ${ENS_PARENT})`);
  } catch (e) {
    console.error(`no HCS receipts: ${(e as Error).message.slice(0, 200)}`);
  }
}
// After each receipt the server publishes <account number>.paidby.eth from it, in the background.
const ensPublish = notary !== null && sepoliaKeyAvailable();
if (!ensPublish) console.log(`ENS subnames off: ${notary ? "no Sepolia key file" : "receipts are off"}`);

const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }));
x402.register("hedera:*", new ExactHederaScheme());

const app = express();
app.use(express.json());

const replay = new ReplayGuard(process.env.PAIDBY_REPLAY_FILE ?? "data/used-payments.txt");

app.get("/health", (_req, res) => {
  res.json({
    ok: true, service: "paidby", account: paidbyAccount, network: NETWORK, feeTinybars: FEE_TINYBARS,
    receiptsTopic: notary?.topic ?? null, receiptsLink: notary ? hashscanTopic(notary.topic) : null,
    ensParent: ENS_PARENT, ensSubnames: ensPublish, idempotency: "Idempotency-Key header on POST /verify; a retry with the same key and body is not charged again",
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

// A retry with the same Idempotency-Key and body gets the stored answer before x402 asks for a new payment.
app.post("/verify", idempotency(new IdempotencyStore()));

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
        description: "PaidBy: verify that an agent's revenue came from outside counterparties. Send an Idempotency-Key header: a retry with the same key and body returns the stored answer and is not charged again.",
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
  const name = typeof (b as { name?: unknown }).name === "string" ? (b as { name: string }).name : undefined;
  res.json({ message: consentMessage({ subject: b.subject, payments: b.payments.map(String), project: b.project, ...(name !== undefined ? { name } : {}) }) });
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
  // Optional ENS name of the agent (any parent): its hedera.account record must be the subject. Checked after the
  // claim, so an old payment cannot buy repeated ENS lookups; on a bad name (400) or unreadable ENS (502) the claim
  // is released and nothing is charged.
  const rawName = (req.body as { name?: unknown } | undefined)?.name;
  let name: string | undefined;
  if (rawName !== undefined) {
    const nc = await checkNameForSubject(rawName, input.subject, async (n) => (await readTexts(n, ["hedera.account"]))["hedera.account"] ?? "");
    if (!nc.ok) {
      replay.release(key);
      res.status(nc.status).json({ error: nc.error });
      return;
    }
    name = nc.name;
    // The signature covers the name exactly as the client sent it.
    input.name = rawName as string;
  }
  const ledger = new MirrorLedger();
  try {
    const report = await verifyRevenue(ledger, input, {
      ...DEFAULT_OPTIONS,
      ownAccounts,
      now: `${Math.floor(Date.now() / 1000)}.0`,
    });
    const checkedAt = new Date().toISOString();
    const body = { ...report, ...(name ? { name } : {}), paidTo: paidbyAccount, feeTinybars: FEE_TINYBARS, mirrorCalls: ledger.calls, checkedAt };
    // The verdict is final before the receipt is written; a failed HCS write does not undo a paid answer.
    let receipt: object = { error: "receipts are off on this server" };
    if (notary) {
      try {
        const posted = await notary.post(buildReceipt({ report, feeTinybars: FEE_TINYBARS, checkedAt, body, paidWith: key }));
        receipt = posted;
        let sub = "";
        try { sub = subnameFor(input.subject); } catch { /* an account id ENS cannot label, e.g. 0.0.0 */ }
        // Only a request the subject signed (C5 pass) may update the subject's ENS name; otherwise anyone could pay to
        // overwrite a good verdict with a rejection. The HCS receipt is written either way.
        if (ensPublish && sub && report.signature.status === "pass") {
          // Pending: published in the background from the receipt on the mirror node; never delays this answer.
          receipt = { ...posted, ens: sub };
          const ref = { topic: posted.topic, sequence: posted.sequence };
          queuePublish(ref, { get: (p) => mirrorGet<MirrorMessage>(p), mirrorWaitMs: 60_000 })
            .then((r) => console.log(`ENS ${r.name} <- ${r.receipt}: ${r.txs.length ? r.txs.map((t) => t.hash).join(" ") : "already up to date"} ${ensAppLink(r.name)}`))
            .catch((e) => console.error(`ENS publish for ${posted.topic}#${posted.sequence} failed: ${safeError(e)}`));
        }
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

// HOST=127.0.0.1 behind a reverse proxy, so the plain-http port is not reachable from outside.
const HOST = process.env.HOST ?? "0.0.0.0";
app.listen(PORT, HOST, () => {
  console.log(`paidby on ${HOST}:${PORT}, account ${paidbyAccount}, fee ${FEE_TINYBARS} tinybars`);
});
