// Checks C1-C6 from specs/SPEC.md: did the money an agent earned come from someone outside its own team?
// Read-only: everything here comes from the ledger (the Hedera mirror node in production).
import { PublicKey } from "@hiero-ledger/sdk";
import { type Ledger, type Tx, mirrorTxId, tsCmp } from "./ledger.js";

export type Status = "pass" | "fail" | "unknown";
export interface CheckResult { id: "C1" | "C2" | "C3" | "C4" | "C5" | "C6"; status: Status; reason: string; evidence: string[] }
export interface PaymentResult { payment: string; payer: string | null; amountTinybars: number; checks: CheckResult[] }
export type Verdict = "verified" | "unverified" | "rejected";
export interface Report { subject: string; verdict: Verdict; verifiedTinybars: number; signature: CheckResult; payments: PaymentResult[] }

export interface VerifyInput { subject: string; payments: string[]; project: string; signature: string }

export interface CheckOptions {
  ownAccounts: Set<string>;
  /** Funding transactions read per account per hop (C3). */
  fundingLimit: number;
  /** Seconds after the payment in which a transfer back from the subject counts as a round trip (C4). */
  roundTripSeconds: number;
  /** Current time as a consensus timestamp; upper bound for C4. */
  now: string;
}

export const DEFAULT_OPTIONS: Omit<CheckOptions, "ownAccounts" | "now"> = { fundingLimit: 25, roundTripSeconds: 30 * 24 * 3600 };

/** Accounts 0.0.1-0.0.1000 are system accounts (treasury and faucet 0.0.2, nodes, fee collectors). */
export function isSystem(account: string): boolean {
  const n = Number(account.split(".")[2]);
  return Number.isFinite(n) && n <= 1000;
}

/**
 * Every account that put money into a transfer: a net HBAR debit from a non-system account. A fee payer whose
 * debit is only the network fee (an x402 facilitator) sent no money and is left out.
 */
export function senders(tx: Tx): string[] {
  const out: string[] = [];
  for (const t of tx.transfers) {
    if (t.amount >= 0 || isSystem(t.account)) continue;
    if (t.account === tx.feePayer && -t.amount <= tx.fee) continue;
    if (!out.includes(t.account)) out.push(t.account);
  }
  return out;
}

/** The payer shown in a report: the sender with the largest debit. */
export function mainSender(tx: Tx): string | null {
  let best: { account: string; amount: number } | null = null;
  const from = new Set(senders(tx));
  for (const t of tx.transfers) if (from.has(t.account) && (!best || t.amount < best.amount)) best = t;
  return best?.account ?? null;
}

/** The exact text the subject signs with its account key (check C5). */
export function consentMessage(input: Omit<VerifyInput, "signature">): string {
  return ["PaidBy verify v1", `subject:${input.subject}`, `payments:${[...input.payments].sort().join(",")}`, `project:${input.project}`].join("\n");
}

function hashscanTx(t: Tx): string {
  return `https://hashscan.io/testnet/transaction/${t.consensus}`;
}

function addSeconds(ts: string, seconds: number): string {
  const [s, n = "0"] = ts.split(".");
  return `${BigInt(s) + BigInt(seconds)}.${n}`;
}

export async function checkSignature(ledger: Ledger, input: VerifyInput): Promise<CheckResult> {
  const key = await ledger.accountKey(input.subject);
  if (!key) return { id: "C5", status: "fail", reason: "subject account has no readable key", evidence: [] };
  let pub: PublicKey;
  try {
    pub = key.type === "ECDSA_SECP256K1" ? PublicKey.fromStringECDSA(key.key)
      : key.type === "ED25519" ? PublicKey.fromStringED25519(key.key)
      : (() => { throw new Error(key.type); })();
  } catch {
    return { id: "C5", status: "fail", reason: `unsupported key type ${key.type}`, evidence: [] };
  }
  let ok = false;
  try {
    ok = pub.verify(Buffer.from(consentMessage(input), "utf8"), Buffer.from(input.signature, "hex"));
  } catch {
    ok = false;
  }
  return ok
    ? { id: "C5", status: "pass", reason: "signed by the subject's account key", evidence: [`${key.type} ${key.key}`] }
    : { id: "C5", status: "fail", reason: "signature does not verify against the subject's account key", evidence: [] };
}

/** C3: walk the payer's funding back two hops; fail if any hop starts at the subject. */
async function checkFunding(ledger: Ledger, subject: string, payer: string, before: string, opt: CheckOptions): Promise<CheckResult> {
  const fundersOf = async (account: string) => {
    const created = (await ledger.accountCreated(account)) ?? "0.0";
    const { txs, truncated } = await ledger.credits(account, created, before, opt.fundingLimit);
    const funders = new Map<string, Tx>();
    for (const t of txs) {
      if (tsCmp(t.consensus, before) >= 0) continue;
      for (const s of senders(t)) if (s !== account && !funders.has(s)) funders.set(s, t);
    }
    const systemOnly = txs.length > 0 && funders.size === 0;
    return { funders, truncated, empty: txs.length === 0, systemOnly };
  };

  const hop1 = await fundersOf(payer);
  if (hop1.funders.has(subject)) {
    return { id: "C3", status: "fail", reason: `the payer was funded by the subject (1 hop)`, evidence: [hashscanTx(hop1.funders.get(subject)!)] };
  }
  let truncated = hop1.truncated;
  for (const [f, viaTx] of hop1.funders) {
    const hop2 = await fundersOf(f);
    truncated ||= hop2.truncated;
    if (hop2.funders.has(subject)) {
      return {
        id: "C3", status: "fail", reason: `the payer was funded by ${f}, which the subject funded (2 hops)`,
        evidence: [hashscanTx(hop2.funders.get(subject)!), hashscanTx(viaTx)],
      };
    }
  }
  if (hop1.empty) return { id: "C3", status: "unknown", reason: "no funding history for the payer before the payment", evidence: [] };
  if (truncated) return { id: "C3", status: "unknown", reason: `funding history longer than ${opt.fundingLimit} transfers per account; not fully walked`, evidence: [] };
  const how = hop1.systemOnly ? "only from system accounts (faucet or treasury), treated as neutral" : `from ${[...hop1.funders.keys()].join(", ")}`;
  return { id: "C3", status: "pass", reason: `no link to the subject within 2 hops; funded ${how}`, evidence: [] };
}

/** C4: after the payment, did money from the subject reach the payer, directly or through one middle account? */
async function checkRoundTrip(ledger: Ledger, subject: string, payer: string, after: string, opt: CheckOptions): Promise<CheckResult> {
  const windowEnd = addSeconds(after, opt.roundTripSeconds);
  const end = tsCmp(windowEnd, opt.now) < 0 ? windowEnd : opt.now;
  const paidTo = (t: Tx) => t.transfers.filter((x) => x.amount > 0 && !isSystem(x.account)).map((x) => x.account);

  const out = await ledger.debits(subject, after, end, opt.fundingLimit);
  let truncated = out.truncated;
  const middles = new Map<string, Tx>();
  for (const t of out.txs) {
    if (tsCmp(t.consensus, after) <= 0 || !senders(t).includes(subject)) continue;
    const to = paidTo(t);
    if (to.includes(payer)) {
      return { id: "C4", status: "fail", reason: "the subject paid the payer back after the payment (round trip)", evidence: [hashscanTx(t)] };
    }
    for (const m of to) if (m !== subject && !middles.has(m)) middles.set(m, t);
  }
  for (const [m, viaTx] of middles) {
    const next = await ledger.debits(m, viaTx.consensus, end, opt.fundingLimit);
    truncated ||= next.truncated;
    for (const t of next.txs) {
      if (tsCmp(t.consensus, viaTx.consensus) <= 0 || !senders(t).includes(m)) continue;
      if (paidTo(t).includes(payer)) {
        return {
          id: "C4", status: "fail", reason: `money went back from the subject to the payer through ${m} (2 hops)`,
          evidence: [hashscanTx(viaTx), hashscanTx(t)],
        };
      }
    }
  }
  if (truncated) return { id: "C4", status: "unknown", reason: "too many outgoing transfers to follow them all", evidence: [] };
  const open = tsCmp(windowEnd, opt.now) > 0 ? "; the window is still open, a later round trip revokes the receipt" : "";
  return { id: "C4", status: "pass", reason: `no money back from the subject to the payer within 2 hops${open}`, evidence: [] };
}

async function checkPayment(ledger: Ledger, input: VerifyInput, payment: string, opt: CheckOptions): Promise<PaymentResult> {
  const { subject } = input;
  const out: PaymentResult = { payment, payer: null, amountTinybars: 0, checks: [] };
  let id: string;
  try {
    id = mirrorTxId(payment);
  } catch {
    out.checks.push({ id: "C1", status: "fail", reason: "not a Hedera transaction id", evidence: [] });
    return out;
  }
  const records = await ledger.transaction(id);
  const tx = records.find((r) => r.transfers.some((t) => t.account === subject && t.amount > 0)) ?? records[0];
  if (!tx) {
    out.checks.push({ id: "C1", status: "fail", reason: "transaction not found on the mirror node", evidence: [] });
    return out;
  }
  const gain = tx.transfers.filter((t) => t.account === subject).reduce((a, t) => a + t.amount, 0);
  if (tx.result !== "SUCCESS" || gain <= 0) {
    const why = tx.result !== "SUCCESS" ? `transaction result ${tx.result}` : "no HBAR paid to the subject";
    out.checks.push({ id: "C1", status: "fail", reason: why, evidence: [hashscanTx(tx)] });
    return out;
  }
  out.amountTinybars = gain;
  out.checks.push({ id: "C1", status: "pass", reason: `${gain} tinybars paid to the subject`, evidence: [hashscanTx(tx)] });

  const payer = mainSender(tx);
  out.payer = payer;
  if (!payer || payer === subject) {
    out.checks.push({ id: "C2", status: "fail", reason: payer ? "the payer is the subject itself" : "no outside sender found", evidence: [] });
    return out;
  }
  out.checks.push({ id: "C2", status: "pass", reason: `payer ${payer} is not the subject`, evidence: [] });

  out.checks.push(await checkFunding(ledger, subject, payer, tx.consensus, opt));
  out.checks.push(await checkRoundTrip(ledger, subject, payer, tx.consensus, opt));

  const ours = [subject, payer].filter((a) => opt.ownAccounts.has(a));
  out.checks.push(ours.length
    ? { id: "C6", status: "fail", reason: `${ours.join(" and ")} ${ours.length > 1 ? "belong" : "belongs"} to PaidBy itself`, evidence: [] }
    : { id: "C6", status: "pass", reason: "neither account belongs to PaidBy", evidence: [] });
  return out;
}

/** Runs every check and folds them into one verdict, following the rules in specs/SPEC.md. */
export async function verifyRevenue(ledger: Ledger, input: VerifyInput, opt: CheckOptions): Promise<Report> {
  const signature = await checkSignature(ledger, input);
  // Deduplicate on the canonical id, then on the consensus record, so one payment can never count twice.
  const unique = new Map<string, string>();
  for (const p of input.payments) {
    let canon = p;
    try { canon = mirrorTxId(p); } catch { /* left as is; C1 reports it */ }
    if (!unique.has(canon)) unique.set(canon, p);
  }
  const payments: PaymentResult[] = [];
  const seenConsensus = new Set<string>();
  for (const p of unique.values()) {
    const r = await checkPayment(ledger, input, p, opt);
    const at = r.checks[0]?.evidence[0];
    if (at && seenConsensus.has(at)) continue;
    if (at) seenConsensus.add(at);
    payments.push(r);
  }

  const all = [signature, ...payments.flatMap((p) => p.checks)];
  const passed = payments.filter((p) => p.checks.length === 5 && p.checks.every((c) => c.status === "pass"));
  const verdict: Verdict = all.some((c) => c.status === "fail") ? "rejected"
    : signature.status === "pass" && passed.length > 0 ? "verified"
    : "unverified";
  const verifiedTinybars = verdict === "verified" ? passed.reduce((a, p) => a + p.amountTinybars, 0) : 0;
  return { subject: input.subject, verdict, verifiedTinybars, signature, payments };
}
