// Pure logic for the PaidBy page. Everything here reads public data from the Hedera testnet mirror node and
// mirrors the server code: booksFrom / list in src/books.ts and src/ledger.ts, checkReceipt in src/hcs.ts.
// No DOM in this file, so it also runs under Node for testing.

export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
export const TOPIC = "0.0.11742531";
export const PAIDBY = "0.0.11553311";
// Mirrors the server's own-account list (src/server.ts ownAccounts): the service account and our demo agent.
export const OWN = new Set(["0.0.11553311", "0.0.11553308"]);

export async function mirrorGet(p) {
  const url = p.startsWith("http") ? p : `${MIRROR}${p}`;
  const r = await fetch(url);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`mirror node answered HTTP ${r.status} for ${p}`);
  return r.json();
}

export function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** All messages of a topic, oldest first, decoded. `json` is null when the message is not JSON. */
export async function readTopic(topic = TOPIC) {
  const out = [];
  let next = `/topics/${topic}/messages?limit=100&order=asc`;
  for (let pages = 0; next && pages < 50; pages++) {
    const r = await mirrorGet(next);
    if (!r) break;
    for (const m of r.messages ?? []) {
      const text = decodeBase64Utf8(m.message);
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      out.push({ sequence: m.sequence_number, consensus: m.consensus_timestamp, writer: m.payer_account_id, text, json });
    }
    next = r.links?.next ? r.links.next.replace(/^\/api\/v1/, "") : null;
  }
  return out;
}

export const hashscan = {
  topic: (topic, seq) => `https://hashscan.io/testnet/topic/${topic}${seq ? `?s=${seq}` : ""}`,
  account: (a) => `https://hashscan.io/testnet/account/${a}`,
  // "0.0.5@1700000000.123" becomes "0.0.5-1700000000-000000123", the form HashScan and the mirror node take.
  tx: (id) => {
    const m = String(id).trim().match(/^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/);
    return m ? `https://hashscan.io/testnet/transaction/${m[1]}-${m[2]}-${m[3].padStart(9, "0")}` : null;
  },
  timestamp: (ts) => `https://hashscan.io/testnet/transaction/${ts}`,
};

/** Compare consensus timestamps "seconds.nanos" without float loss (src/ledger.ts tsCmp). */
export function tsCmp(a, b) {
  const [as, an = "0"] = a.split(".");
  const [bs, bn = "0"] = b.split(".");
  if (as.length !== bs.length) return as.length - bs.length;
  if (as !== bs) return as < bs ? -1 : 1;
  const x = an.padEnd(9, "0"), y = bn.padEnd(9, "0");
  return x === y ? 0 : x < y ? -1 : 1;
}

function toTx(t) {
  return { id: t.transaction_id, consensus: t.consensus_timestamp, result: t.result, name: t.name, transfers: t.transfers ?? [] };
}

// Same paging as MirrorLedger.list: the mirror node walks time in windows and can return empty pages with a
// `next` link, so we stop after 12 pages or once the next window starts after `to`.
async function list(account, type, from, to, limit) {
  const MAX_PAGES = 12;
  const txs = [];
  let pages = 0;
  let next = `/transactions?account.id=${account}&type=${type}&result=success&order=asc&limit=100` +
    `&timestamp=gte:${from}&timestamp=lte:${to}`;
  while (next && txs.length < limit && pages < MAX_PAGES) {
    const r = await mirrorGet(next);
    pages++;
    if (!r) { next = null; break; }
    txs.push(...r.transactions.map(toTx));
    next = r.links?.next ? r.links.next.replace(/^\/api\/v1/, "") : null;
    const gt = next?.match(/timestamp=gt:([\d.]+)/)?.[1];
    if (gt && tsCmp(gt, to) >= 0) next = null;
  }
  return { txs: txs.slice(0, limit), truncated: txs.length > limit || next !== null };
}

const isSystem = (a) => Number(a.split(".")[2]) <= 1000;
const HCS = new Set(["CONSENSUSSUBMITMESSAGE", "CONSENSUSCREATETOPIC", "CONSENSUSUPDATETOPIC"]);

/** Port of booksFrom in src/books.ts. Amounts in tinybars. */
export function booksFrom(account, txs, own, from, to, truncated) {
  const seen = new Set();
  const b = { account, from, to, incomeOutside: 0, incomeOwn: 0, incomeOther: 0, costHcs: 0, costOther: 0, netOutside: 0,
    outsidePayers: [], transactions: 0, truncated, note: "successful transactions only; fees of failed transactions are not counted" };
  const payers = new Set();
  const rows = [];
  for (const t of [...txs].sort((x, y) => tsCmp(x.consensus, y.consensus))) {
    const k = `${t.id}/${t.consensus}`;
    if (seen.has(k) || t.result !== "SUCCESS") continue;
    seen.add(k);
    const net = t.transfers.filter((x) => x.account === account).reduce((s, x) => s + x.amount, 0);
    if (net === 0) continue;
    b.transactions++;
    let kind;
    let counterparty = null;
    if (net > 0) {
      const senders = t.transfers.filter((x) => x.amount < 0 && x.account !== account && !isSystem(x.account));
      const payer = senders.sort((x, y) => x.amount - y.amount)[0]?.account;
      counterparty = payer ?? null;
      if (!payer) { b.incomeOther += net; kind = "otherIncome"; }
      else if (!own.has(payer)) { b.incomeOutside += net; payers.add(payer); kind = "outside"; } else { b.incomeOwn += net; kind = "own"; }
    } else if (HCS.has(t.name)) { b.costHcs += -net; kind = "hcs"; }
    else { b.costOther += -net; kind = "other"; }
    rows.push({ id: t.id, consensus: t.consensus, name: t.name, net, kind, counterparty });
  }
  b.outsidePayers = [...payers];
  b.netOutside = b.incomeOutside - b.costHcs - b.costOther;
  return { books: b, rows };
}

/** Port of readBooks in src/books.ts. */
export async function readBooks(account = PAIDBY, own = OWN, now = `${Math.floor(Date.now() / 1000)}.0`) {
  const acc = await mirrorGet(`/accounts/${account}`);
  const created = acc?.created_timestamp ?? "0.0";
  const LIMIT = 1000;
  const [c, d] = await Promise.all([list(account, "credit", created, now, LIMIT), list(account, "debit", created, now, LIMIT)]);
  return booksFrom(account, [...c.txs, ...d.txs], own, created, now, c.truncated || d.truncated);
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Same rule as reportHash in src/hcs.ts: SHA-256 of JSON.stringify of the body. */
export const reportHash = (body) => sha256Hex(JSON.stringify(body));

/** Reads one topic message and decodes it. Null when the mirror node does not have it. */
export async function readMessage(topic, sequence) {
  const m = await mirrorGet(`/topics/${topic}/messages/${sequence}`);
  if (!m) return null;
  let json = null;
  try { json = JSON.parse(decodeBase64Utf8(m.message)); } catch { /* not JSON */ }
  return { topic, sequence: m.sequence_number, consensus: m.consensus_timestamp, writer: m.payer_account_id, json };
}

/**
 * Port of checkReceipt in src/hcs.ts. Returns { ok, problem, hash, onChain }: problem is null when the report
 * matches its receipt, otherwise it says what is wrong, in the server's own words.
 */
export async function checkReceipt(received, get = readMessage, pinned = { topic: TOPIC, writer: PAIDBY }) {
  const { receipt, ...body } = received;
  const hash = await reportHash(body);
  if (!receipt?.topic || !receipt.sequence) return { ok: false, hash, problem: "the report has no receipt" };
  // Topic and writer are pinned here, never taken from the report, so a look-alike server with its own topic fails.
  if (receipt.topic !== pinned.topic) return { ok: false, hash, problem: `receipt is in topic ${receipt.topic}, not PaidBy's ${pinned.topic}` };
  const expectedWriter = pinned.writer;
  const m = await get(receipt.topic, receipt.sequence);
  if (!m) return { ok: false, hash, problem: `receipt ${receipt.topic}#${receipt.sequence} is not on the mirror node yet` };
  if (m.writer !== expectedWriter) return { ok: false, hash, message: m, problem: `receipt was written by ${m.writer}, not by PaidBy (${expectedWriter})` };
  if (!m.json) return { ok: false, hash, message: m, problem: "receipt is not PaidBy JSON" };
  if (m.json.reportSha256 !== hash) return { ok: false, hash, message: m, onChain: m.json, problem: "the report differs from the one PaidBy recorded" };
  return { ok: true, hash, message: m, onChain: m.json, problem: null };
}

/** "0.0.11742531#2" into { topic, sequence }. */
export function parseReceiptRef(s) {
  const m = String(s ?? "").trim().match(/^(\d+\.\d+\.\d+)#(\d+)$/);
  return m ? { topic: m[1], sequence: Number(m[2]) } : null;
}

/** "0.0.5@1700000000.123" into the mirror node form "0.0.5-1700000000-000000123", or null. */
export function mirrorTxId(id) {
  const m = String(id ?? "").trim().match(/^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/);
  return m ? `${m[1]}-${m[2]}-${m[3].padStart(9, "0")}` : null;
}

/**
 * Per-payment checks as [{ id, status }], from either receipt format: the old string
 * "C1:pass C2:fail ..." (receipts #1-#2) or the new five letters for C1, C2, C3, C4, C6 (p, f, u, -).
 */
export function paymentChecks(p) {
  if (typeof p?.c === "string") {
    const ORDER = ["C1", "C2", "C3", "C4", "C6"];
    const WORD = { p: "pass", f: "fail", u: "unknown", "-": "not run" };
    return ORDER.map((id, i) => ({ id, status: WORD[p.c[i]] ?? "not run" }));
  }
  return String(p?.checks ?? "").split(/\s+/).filter(Boolean).map((x) => { const [id, status] = x.split(":"); return { id, status }; });
}

/** Whether the x402 payment named in paidWith settled: "paid", "not settled", or "unknown" when not readable. */
export async function paymentStatus(paidWith, feeTinybars) {
  const id = mirrorTxId(paidWith);
  if (!id) return { status: "unknown" };
  const r = await mirrorGet(`/transactions/${id}`);
  const txs = r?.transactions ?? [];
  if (!txs.length) return { status: "not settled to PaidBy", id };
  const fee = Number(feeTinybars) || 0;
  // Paid means: the transaction succeeded and credited PaidBy's account with at least the receipt's fee.
  const ok = txs.some((t) => t.result === "SUCCESS" &&
    (t.transfers ?? []).filter((x) => x.account === PAIDBY).reduce((s, x) => s + x.amount, 0) >= fee && fee > 0);
  return { status: ok ? "paid" : "not settled to PaidBy", id, consensus: txs[0].consensus_timestamp };
}

/**
 * Who really paid a payment: the account with the largest HBAR outflow in the transaction, leaving out system
 * accounts (0.0.1000 and below) and the recipient. The transaction id's account is only the submitter.
 */
export async function paymentPayer(paymentId, recipient) {
  const id = mirrorTxId(paymentId);
  if (!id) return null;
  const r = await mirrorGet(`/transactions/${id}`);
  // One id can carry several records (here a key update and the transfer), so look at every successful one.
  const transfers = (r?.transactions ?? []).filter((x) => x.result === "SUCCESS").flatMap((x) => x.transfers ?? []);
  const out = transfers.filter((x) => x.amount < 0 && x.account !== recipient && Number(x.account.split(".")[2]) > 1000);
  return out.sort((a, b) => a.amount - b.amount)[0]?.account ?? null;
}

export const hbar = (tinybars) => (tinybars / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 });
