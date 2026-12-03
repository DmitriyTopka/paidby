// PaidBy HTTP service. POST /verify is sold over x402 (Hedera testnet, Blocky402 facilitator).
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import { FACILITATOR, FEE_TINYBARS, NETWORK, PORT, loadAddress } from "./config.js";
import { accountIdByEvm } from "./mirror.js";
import { ReplayGuard, paymentKey } from "./replay.js";

const paidbyAccount = await accountIdByEvm(loadAddress("service"));

const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR }));
x402.register("hedera:*", new ExactHederaScheme());

const app = express();
app.use(express.json());

const replay = new ReplayGuard(process.env.PAIDBY_REPLAY_FILE ?? "data/used-payments.txt");

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "paidby", account: paidbyAccount, network: NETWORK, feeTinybars: FEE_TINYBARS });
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

interface VerifyRequest { subject?: string; payments?: string[]; project?: string; signature?: string }

app.post("/verify", (req, res) => {
  // x402 has verified the payment before this handler runs; claim it so it buys only one verification.
  const key = paymentKey(req.header("payment-signature") ?? req.header("x-payment") ?? "");
  if (!key) {
    res.status(400).json({ error: "payment is not a Hedera transfer" });
    return;
  }
  if (!replay.claim(key)) {
    res.status(409).json({ error: "this payment was already used; sign a new one" });
    return;
  }
  const body = (req.body ?? {}) as VerifyRequest;
  if (!body.subject || !Array.isArray(body.payments) || body.payments.length === 0) {
    res.status(400).json({ error: "subject and a non-empty payments list are required" });
    return;
  }
  // Checks C1-C6 are not wired in yet: the request is accepted and paid, the verdict comes later.
  res.json({
    status: "accepted",
    verdict: "pending",
    subject: body.subject,
    payments: body.payments,
    paidTo: paidbyAccount,
    feeTinybars: FEE_TINYBARS,
    note: "fee settled over x402; checks C1-C6 run in the next build step",
    receivedAt: new Date().toISOString(),
  });
});

app.listen(PORT, () => {
  console.log(`paidby on :${PORT}, account ${paidbyAccount}, fee ${FEE_TINYBARS} tinybars`);
});
