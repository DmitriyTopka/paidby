// Checks C1-C6 from specs/SPEC.md: did the money an agent earned come from someone outside its own team?
// Read-only: everything here comes from the ledger (the Hedera mirror node in production).
//
// What a "verified" verdict proves, and what it does not: no money link between the subject and any payer
// within 2 hops (HBAR and HTS tokens), payers that did not come out of nowhere, and the subject's signed claim.
// It raises the cost of faking revenue; it cannot see off-chain deals or longer laundering chains.
import { PublicKey } from "@hiero-ledger/sdk";
import { BudgetExceeded, type Ledger, type Tx, mirrorTxId, tsCmp } from "./ledger.js";

export type Status = "pass" | "fail" | "unknown";
export type CheckId = "C1" | "C2" | "C3" | "C4" | "C5" | "C6";
export interface CheckResult { id: CheckId; status: Status; reason: string; evidence: string[] }
export interface PaymentResult { payment: string; payers: string[]; amountTinybars: number; consensus: string | null; checks: CheckResult[] }
export type Verdict = "verified" | "unverified" | "rejected";
export interface Report {
  subject: string;
  verdict: Verdict;
  verifiedTinybars: number;
  /** While C4's round-trip window is still open the verdict is provisional until this date (ISO). */
  provisionalUntil: string | null;
  /** What the verdict means in plain words, and what it does not prove. */
  meaning: string;
  signature: CheckResult;
  payments: PaymentResult[];
}

export interface VerifyInput {
  subject: string; payments: string[]; project: string; signature: string;
  /** Optional ENS name the subject claims; when present it is part of the signed consent. */
  name?: string;
}

export interface CheckOptions {
  ownAccounts: Set<string>;
  /** Transactions read per account when walking history. */
  fundingLimit: number;
  /** Most accounts followed at each hop of C3 and C4; more than that gives "unknown". */
  maxFanout: number;
  /** Seconds after the payment in which money back from the subject counts as a round trip (C4). */
  roundTripSeconds: number;
  /** A payer funded only by system accounts must have paid at least this many other accounts... */
  independentRecipients: number;
  /** ...at least this much HBAR each (tinybars) before the payment, to count as a real, independent payer. */
  independentMinTinybars: number;
  /** Current time as a consensus timestamp. */
  now: string;
}

export const DEFAULT_OPTIONS: Omit<CheckOptions, "ownAccounts" | "now"> = {
  fundingLimit: 100,
  maxFanout: 10,
  roundTripSeconds: 30 * 24 * 3600,
  independentRecipients: 2,
  independentMinTinybars: 10_000_000, // 0.1 HBAR
};

/** Accounts 0.0.1-0.0.1000 are system accounts (treasury and faucet 0.0.2, nodes, fee collectors). */
export function isSystem(account: string): boolean {
  const n = Number(account.split(".")[2]);
  return Number.isFinite(n) && n <= 1000;
}

/**
 * Every account that put value into a transaction: a net HBAR debit or any HTS token debit, from a non-system
 * account. The fee payer is left out only when its HBAR debit is no more than the network fee AND the other
 * senders' HBAR debits cover every HBAR credit to a non-system account (an x402 facilitator relaying a payment).
 */
export function senders(tx: Tx): string[] {
  const out = new Set<string>();
  const credited = tx.transfers.filter((t) => t.amount > 0 && !isSystem(t.account)).reduce((a, t) => a + t.amount, 0);
  const others = tx.transfers
    .filter((t) => t.amount < 0 && !isSystem(t.account) && t.account !== tx.feePayer)
    .reduce((a, t) => a - t.amount, 0);
  for (const t of tx.transfers) {
    if (t.amount >= 0 || isSystem(t.account)) continue;
    const feeOnly = t.account === tx.feePayer && -t.amount <= tx.fee && others >= credited;
    if (!feeOnly) out.add(t.account);
  }
  for (const t of tx.tokenTransfers) if (t.amount < 0 && !isSystem(t.account)) out.add(t.account);
  return [...out];
}

/** Accounts that received value (HBAR or tokens) in a transaction, system accounts left out. */
export function receivers(tx: Tx): string[] {
  const out = new Set<string>();
  for (const t of tx.transfers) if (t.amount > 0 && !isSystem(t.account)) out.add(t.account);
  for (const t of tx.tokenTransfers) if (t.amount > 0 && !isSystem(t.account)) out.add(t.account);
  return [...out];
}

/** The exact text the subject signs with its account key (check C5). */
export function consentMessage(input: Omit<VerifyInput, "signature">): string {
  const lines = ["PaidBy verify v1", `subject:${input.subject}`, `payments:${[...input.payments].sort().join(",")}`, `project:${input.project}`];
  // The subject signs its ENS name too, so nobody else can pair a name of theirs with the subject's report.
  if (input.name !== undefined) lines.push(`name:${input.name}`);
  return lines.join("\n");
}

const hashscan = (t: Tx) => `https://hashscan.io/testnet/transaction/${t.consensus}`;
const hashscanAccount = (a: string) => `https://hashscan.io/testnet/account/${a}`;

function addSeconds(ts: string, seconds: number): string {
  const [s, n = "0"] = ts.split(".");
  return `${BigInt(s) + BigInt(seconds)}.${n}`;
}

function tsToIso(ts: string): string {
  return new Date(Number(ts.split(".")[0]) * 1000).toISOString();
}

/** Worst status wins: fail over unknown over pass. */
function worst(results: CheckResult[], id: CheckId, passReason: string): CheckResult {
  const fail = results.filter((r) => r.status === "fail");
  if (fail.length) return { id, status: "fail", reason: fail.map((r) => r.reason).join("; "), evidence: fail.flatMap((r) => r.evidence) };
  const unk = results.filter((r) => r.status === "unknown");
  if (unk.length) return { id, status: "unknown", reason: unk.map((r) => r.reason).join("; "), evidence: unk.flatMap((r) => r.evidence) };
  return { id, status: "pass", reason: results.length === 1 ? results[0].reason : passReason, evidence: results.flatMap((r) => r.evidence) };
}

async function publicKeyOf(ledger: Ledger, account: string): Promise<{ type: string; key: PublicKey } | { type: string; key: null }> {
  const k = await ledger.accountKey(account);
  if (!k) return { type: "none", key: null };
  try {
    if (k.type === "ECDSA_SECP256K1") return { type: k.type, key: PublicKey.fromStringECDSA(k.key) };
    if (k.type === "ED25519") return { type: k.type, key: PublicKey.fromStringED25519(k.key) };
  } catch { /* fall through */ }
  return { type: k.type, key: null };
}

export async function checkSignature(ledger: Ledger, input: VerifyInput): Promise<CheckResult> {
  const pub = await publicKeyOf(ledger, input.subject);
  if (!pub.key) {
    // Key lists and threshold keys are not supported yet: we cannot say the claim is false, only unchecked.
    return { id: "C5", status: "unknown", reason: `cannot check a signature for key type ${pub.type}`, evidence: [hashscanAccount(input.subject)] };
  }
  let ok = false;
  try {
    ok = pub.key.verify(Buffer.from(consentMessage(input), "utf8"), Buffer.from(input.signature, "hex"));
  } catch {
    ok = false;
  }
  return ok
    ? { id: "C5", status: "pass", reason: "signed by the subject's account key", evidence: [hashscanAccount(input.subject)] }
    : { id: "C5", status: "fail", reason: "signature does not verify against the subject's account key", evidence: [hashscanAccount(input.subject)] };
}

interface History { txs: Tx[]; truncated: boolean }

async function creditsBefore(ledger: Ledger, account: string, before: string, opt: CheckOptions): Promise<History | null> {
  const created = await ledger.accountCreated(account);
  if (!created) return null;
  const h = await ledger.credits(account, created, before, opt.fundingLimit);
  return { txs: h.txs.filter((t) => tsCmp(t.consensus, before) < 0), truncated: h.truncated };
}

/** C3 for one payer: walk its funding back two hops; fail if any hop starts at the subject. */
async function checkFunding(ledger: Ledger, subject: string, payer: string, before: string, opt: CheckOptions): Promise<CheckResult> {
  // Same key on both accounts means one owner.
  const [sk, pk] = await Promise.all([publicKeyOf(ledger, subject), publicKeyOf(ledger, payer)]);
  if (sk.key && pk.key && sk.key.toStringRaw() === pk.key.toStringRaw()) {
    return { id: "C3", status: "fail", reason: `payer ${payer} uses the same public key as the subject`, evidence: [hashscanAccount(payer), hashscanAccount(subject)] };
  }

  const hop1 = await creditsBefore(ledger, payer, before, opt);
  if (!hop1) return { id: "C3", status: "unknown", reason: `no creation record for payer ${payer}`, evidence: [] };
  if (hop1.txs.length === 0) return { id: "C3", status: "unknown", reason: `no funding history for payer ${payer} before the payment`, evidence: [] };
  let truncated = hop1.truncated;

  const funders = new Map<string, Tx>();
  for (const t of hop1.txs) for (const s of senders(t)) if (s !== payer && !funders.has(s)) funders.set(s, t);
  // Funders that put in a real amount: dust from an established wallet must not lend a faucet wallet its history.
  const material = materialFunders(hop1.txs, payer, opt);
  if (funders.has(subject)) {
    return { id: "C3", status: "fail", reason: `payer ${payer} was funded by the subject (1 hop)`, evidence: [hashscan(funders.get(subject)!)] };
  }
  if (funders.size > opt.maxFanout) truncated = true;
  const hop2Funders = new Map<string, Tx>();
  let systemOnly = 0; // material payer funders that were themselves funded only by system accounts (the faucet)
  for (const [f, viaTx] of [...funders].slice(0, opt.maxFanout)) {
    const hop2 = await creditsBefore(ledger, f, before, opt);
    if (!hop2) { truncated = true; continue; }
    truncated ||= hop2.truncated;
    const back = hop2.txs.find((t) => senders(t).includes(subject));
    if (back) {
      return { id: "C3", status: "fail", reason: `payer ${payer} was funded by ${f}, which the subject funded (2 hops)`, evidence: [hashscan(back), hashscan(viaTx)] };
    }
    for (const t of hop2.txs) for (const s of senders(t)) if (s !== f && s !== payer && !hop2Funders.has(s)) hop2Funders.set(s, t);
    if (material.has(f) && materialFunders(hop2.txs, f, opt, payer).size === 0) systemOnly++; // money the payer sent round does not count
  }
  if (truncated) {
    return { id: "C3", status: "unknown", reason: `funding history of payer ${payer} is too long or too wide to walk fully (${opt.fundingLimit} transfers, ${opt.maxFanout} accounts per hop)`, evidence: [] };
  }

  // A common funder: one wallet that funded both the payer's side and the subject's side is the cheapest way
  // for a team to pay itself, so it is not proof of an outside customer.
  const common = await commonFunder(ledger, subject, payer, before, funders, hop2Funders, opt);
  if (common) return common;

  if (material.size === 0) {
    // Funded only by system accounts (the testnet faucet is 0.0.2). That alone proves nothing: anyone can make
    // such a wallet in a minute. Require independent spending: the payer paid other accounts, not the subject
    // and not anyone the subject paid, a real amount each, before this payment.
    return independentSpending(ledger, subject, payer, before, opt);
  }
  if (systemOnly === material.size) {
    // Funded only through faucet wallets: one more hop costs nothing, so the same rule applies one level up.
    // Either the payer or one of its funders must show independent spending (the payer itself not counted).
    for (const f of material) {
      const r = await independentSpending(ledger, subject, f, before, opt, payer);
      if (r.status === "pass") return { ...r, reason: `payer ${payer} was funded by ${f}, a faucet wallet that has paid other accounts on its own` };
    }
    const own = await independentSpending(ledger, subject, payer, before, opt);
    if (own.status !== "pass") return { ...own, reason: `payer ${payer} was funded only through faucet wallets, and neither it nor its funders have paid ${opt.independentRecipients} other accounts on their own` };
    return own;
  }
  return { id: "C3", status: "pass", reason: `payer ${payer}: no link to the subject within 2 hops; funded by ${[...funders.keys()].join(", ")}`, evidence: [hashscanAccount(payer)] };
}

/** Non-system senders that, together, credited `account` at least the independence threshold. */
function materialFunders(txs: Tx[], account: string, opt: CheckOptions, skip = ""): Set<string> {
  const sum = new Map<string, number>();
  for (const t of txs) {
    const got = t.transfers.filter((x) => x.account === account && x.amount > 0).reduce((a, x) => a + x.amount, 0);
    for (const s of senders(t)) if (s !== account && s !== skip) sum.set(s, (sum.get(s) ?? 0) + got);
  }
  return new Set([...sum].filter(([, v]) => v >= opt.independentMinTinybars).map(([k]) => k));
}

/**
 * Did one wallet fund both sides? Looks for: a payer funder (1 hop) that paid the subject or one of the
 * subject's own funders, and a payer funder at 2 hops that also funded the subject directly. Unknown, not
 * fail: an investor may fund both honestly, but it does not prove an outside customer either.
 */
async function commonFunder(
  ledger: Ledger, subject: string, payer: string, before: string,
  funders: Map<string, Tx>, hop2Funders: Map<string, Tx>, opt: CheckOptions,
): Promise<CheckResult | null> {
  const sub = await creditsBefore(ledger, subject, before, opt);
  // A subject with a long history (a successful project) is not punished: we skip what we cannot read and
  // list that as a known limit, rather than answer unknown to every busy project.
  if (!sub) return null;
  const subjectFunders = new Map<string, Tx>();
  for (const t of sub.txs) for (const s of senders(t)) if (s !== subject && s !== payer && !subjectFunders.has(s)) subjectFunders.set(s, t);

  for (const [g, t] of hop2Funders) {
    if (g !== payer && subjectFunders.has(g)) {
      return { id: "C3", status: "unknown", reason: `${g} funded both the subject and a funder of payer ${payer}`, evidence: [hashscan(subjectFunders.get(g)!), hashscan(t)] };
    }
  }
  for (const [f, viaTx] of [...funders].slice(0, opt.maxFanout)) {
    const created = await ledger.accountCreated(f);
    if (!created) continue;
    const out = await ledger.debits(f, created, before, opt.fundingLimit);
    // An exchange or hub wallet pays out to many people: a long history is skipped, not held against the payer.
    for (const t of out.txs) {
      if (tsCmp(t.consensus, before) >= 0 || !senders(t).includes(f)) continue;
      // Only a direct payment to the subject counts: one exchange paying two customers is normal, not a sign.
      if (receivers(t).includes(subject)) {
        return { id: "C3", status: "unknown", reason: `${f} funded payer ${payer} and also paid the subject`, evidence: [hashscan(t), hashscan(viaTx)] };
      }
    }
  }
  return null;
}

async function independentSpending(ledger: Ledger, subject: string, payer: string, before: string, opt: CheckOptions, exclude = ""): Promise<CheckResult> {
  const created = (await ledger.accountCreated(payer))!;
  const spent = await ledger.debits(payer, created, before, opt.fundingLimit);
  const subjectCreated = await ledger.accountCreated(subject);
  const subjectPaid = new Set<string>();
  if (subjectCreated) {
    const sp = await ledger.debits(subject, subjectCreated, before, opt.fundingLimit);
    if (sp.truncated) {
      return { id: "C3", status: "unknown", reason: "the subject's own payment history is too long to rule out that it paid the payer's other recipients", evidence: [] };
    }
    for (const t of sp.txs) if (senders(t).includes(subject)) for (const r of receivers(t)) subjectPaid.add(r);
  }
  if (spent.truncated) {
    return { id: "C3", status: "unknown", reason: `spending history of payer ${payer} is too long to read fully`, evidence: [hashscanAccount(payer)] };
  }
  const recipients = new Map<string, Tx>();
  for (const t of spent.txs) {
    if (tsCmp(t.consensus, before) >= 0) continue;
    // Count only transfers the payer paid alone (fee-only payers aside, see senders()). Then every recipient's
    // money is the payer's own; with a co-sender nobody can tell whose money reached whom.
    const from = senders(t);
    if (from.length !== 1 || from[0] !== payer) continue;
    for (const x of t.transfers) {
      if (x.amount < opt.independentMinTinybars || isSystem(x.account)) continue;
      if (x.account === payer || x.account === exclude || x.account === subject || subjectPaid.has(x.account)) continue;
      if (!recipients.has(x.account)) recipients.set(x.account, t);
    }
  }
  if (recipients.size >= opt.independentRecipients) {
    return {
      id: "C3", status: "pass",
      reason: `payer ${payer} was funded only by system accounts but has paid ${recipients.size} other accounts on its own`,
      evidence: [...recipients.values()].slice(0, 3).map(hashscan),
    };
  }
  return {
    id: "C3", status: "unknown",
    reason: `payer ${payer} was funded only by the faucet or other system accounts and has paid fewer than ${opt.independentRecipients} other accounts at least ${opt.independentMinTinybars / 1e8} HBAR each; such a wallet takes a minute to make, so it does not prove an outside customer`,
    evidence: [hashscanAccount(payer)],
  };
}

/** C4 for one payer: after the payment, does value from the subject reach the payer, directly or via one account? */
async function checkRoundTrip(ledger: Ledger, subject: string, payer: string, after: string, opt: CheckOptions): Promise<CheckResult> {
  const windowEnd = addSeconds(after, opt.roundTripSeconds);
  const end = tsCmp(windowEnd, opt.now) < 0 ? windowEnd : opt.now;

  const out = await ledger.debits(subject, after, end, opt.fundingLimit);
  let truncated = out.truncated;
  const middles = new Map<string, Tx>();
  for (const t of out.txs) {
    if (tsCmp(t.consensus, after) <= 0 || !senders(t).includes(subject)) continue;
    const to = receivers(t);
    if (to.includes(payer)) {
      return { id: "C4", status: "fail", reason: `the subject sent value back to payer ${payer} after the payment (round trip)`, evidence: [hashscan(t)] };
    }
    for (const m of to) if (m !== subject && !middles.has(m)) middles.set(m, t);
  }
  if (middles.size > opt.maxFanout) truncated = true;
  for (const [m, viaTx] of [...middles].slice(0, opt.maxFanout)) {
    const next = await ledger.debits(m, viaTx.consensus, end, opt.fundingLimit);
    truncated ||= next.truncated;
    const back = next.txs.find((t) => tsCmp(t.consensus, viaTx.consensus) > 0 && senders(t).includes(m) && receivers(t).includes(payer));
    if (back) {
      return { id: "C4", status: "fail", reason: `value went back from the subject to payer ${payer} through ${m} (2 hops)`, evidence: [hashscan(viaTx), hashscan(back)] };
    }
  }
  if (truncated) return { id: "C4", status: "unknown", reason: `too many outgoing transfers after the payment to follow them all (${opt.maxFanout} accounts per hop)`, evidence: [] };
  const open = tsCmp(windowEnd, opt.now) > 0;
  return {
    id: "C4", status: "pass",
    reason: `no value back from the subject to payer ${payer} within 2 hops` + (open ? `; window open until ${tsToIso(windowEnd)}, re-run /verify after that to confirm` : ""),
    evidence: [],
  };
}

async function checkPayment(ledger: Ledger, input: VerifyInput, payment: string, opt: CheckOptions): Promise<PaymentResult> {
  const { subject } = input;
  const out: PaymentResult = { payment, payers: [], amountTinybars: 0, consensus: null, checks: [] };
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
    // A payment made seconds ago may not be indexed yet: unknown, not a false "rejected".
    out.checks.push({ id: "C1", status: "unknown", reason: "transaction not on the mirror node (yet); try again in a minute", evidence: [] });
    return out;
  }
  out.consensus = tx.consensus;
  const gain = tx.transfers.filter((t) => t.account === subject).reduce((a, t) => a + t.amount, 0);
  if (tx.result !== "SUCCESS" || gain <= 0) {
    const why = tx.result !== "SUCCESS" ? `transaction result ${tx.result}` : "no HBAR paid to the subject";
    out.checks.push({ id: "C1", status: "fail", reason: why, evidence: [hashscan(tx)] });
    return out;
  }
  out.amountTinybars = gain;
  out.checks.push({ id: "C1", status: "pass", reason: `${gain} tinybars paid to the subject`, evidence: [hashscan(tx)] });

  // Every sender is a payer: C3, C4 and C6 run for each of them, so a second, smaller sender cannot hide.
  const payers = senders(tx);
  out.payers = payers;
  if (payers.includes(subject)) {
    out.checks.push({ id: "C2", status: "fail", reason: "the subject is one of the senders of its own payment", evidence: [hashscan(tx)] });
    return out;
  }
  if (payers.length === 0) {
    out.checks.push({ id: "C2", status: "fail", reason: "no outside sender: the money came only from system accounts (for example the faucet)", evidence: [hashscan(tx)] });
    return out;
  }
  out.checks.push({ id: "C2", status: "pass", reason: `payer${payers.length > 1 ? "s" : ""} ${payers.join(", ")} not the subject`, evidence: payers.map(hashscanAccount) });

  const c3: CheckResult[] = [];
  const c4: CheckResult[] = [];
  for (const p of payers) {
    c3.push(await checkFunding(ledger, subject, p, tx.consensus, opt));
    c4.push(await checkRoundTrip(ledger, subject, p, tx.consensus, opt));
  }
  out.checks.push(worst(c3, "C3", "no link to the subject within 2 hops for any payer"));
  out.checks.push(worst(c4, "C4", "no value back to any payer within 2 hops"));

  const ours = [subject, ...payers].filter((a) => opt.ownAccounts.has(a));
  out.checks.push(ours.length
    ? { id: "C6", status: "fail", reason: `${ours.join(" and ")} ${ours.length > 1 ? "belong" : "belongs"} to PaidBy itself`, evidence: ours.map(hashscanAccount) }
    : { id: "C6", status: "pass", reason: "no account in this payment belongs to PaidBy", evidence: [] });
  return out;
}

/** Plain-words meaning of each verdict. "verified" is not proof: see README, "What PaidBy does not catch". */
export const MEANING: Record<Verdict, string> = {
  verified: "No link to the subject found within 2 hops. Not proof: the cheapest known way around it takes 2 extra transfers, and every step stays public on the ledger.",
  rejected: "A check failed: a link to the subject was found, the payment or signature is not valid, or an account is PaidBy's own. See the failing check.",
  unverified: "Not enough data to decide. This is not an accusation.",
};

/**
 * Runs every check and folds them into one verdict:
 * - rejected: any check fails for any payment (one bad payment taints the whole claim);
 * - verified: nothing fails, the signature passes, and at least one payment passes all checks;
 * - unverified: otherwise (something could not be decided).
 * Verified revenue counts only payments that passed every check.
 */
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
    let r: PaymentResult;
    try {
      r = await checkPayment(ledger, input, p, opt);
    } catch (e) {
      if (!(e instanceof BudgetExceeded)) throw e;
      r = { payment: p, payers: [], amountTinybars: 0, consensus: null, checks: [{ id: "C1", status: "unknown", reason: `check stopped: ${e.message}`, evidence: [] }] };
    }
    if (r.consensus && seenConsensus.has(r.consensus)) continue;
    if (r.consensus) seenConsensus.add(r.consensus);
    payments.push(r);
  }

  const all = [signature, ...payments.flatMap((p) => p.checks)];
  const passed = payments.filter((p) => p.checks.length === 5 && p.checks.every((c) => c.status === "pass"));
  const verdict: Verdict = all.some((c) => c.status === "fail") ? "rejected"
    : signature.status === "pass" && passed.length > 0 ? "verified"
    : "unverified";
  const verifiedTinybars = verdict === "verified" ? passed.reduce((a, p) => a + p.amountTinybars, 0) : 0;

  let provisionalUntil: string | null = null;
  if (verdict === "verified") {
    const ends = passed.map((p) => addSeconds(p.consensus!, opt.roundTripSeconds)).filter((e) => tsCmp(e, opt.now) > 0);
    if (ends.length) provisionalUntil = tsToIso(ends.sort(tsCmp)[ends.length - 1]);
  }
  return { subject: input.subject, verdict, verifiedTinybars, provisionalUntil, meaning: MEANING[verdict], signature, payments };
}
