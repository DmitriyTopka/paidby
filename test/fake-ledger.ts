// In-memory ledger for offline tests: a list of transfers, each with a consensus time.
import type { AccountKey, Ledger, Tx } from "../src/ledger.js";
import { mirrorTxId, tsCmp } from "../src/ledger.js";

export class FakeLedger implements Ledger {
  txs: Tx[] = [];
  created = new Map<string, string>();
  keys = new Map<string, AccountKey>();
  private seq = 0;

  /** Adds a transfer at time `at` (seconds). `from` pays `amount` to `to`; `fee` goes to node 0.0.3. Returns its tx id. */
  pay(from: string, to: string, amount: number, at: number, opts: { result?: string; feePayer?: string } = {}): string {
    const feePayer = opts.feePayer ?? from;
    const id = `${feePayer}@${at}.${String(++this.seq).padStart(9, "0")}`;
    const fee = 1000;
    const transfers = [
      { account: from, amount: -amount - (feePayer === from ? fee : 0) },
      { account: to, amount },
      { account: "0.0.3", amount: fee },
    ];
    if (feePayer !== from) transfers.push({ account: feePayer, amount: -fee });
    for (const a of [from, to]) if (!this.created.has(a)) this.created.set(a, `${at - 1}.0`);
    this.txs.push({ id: mirrorTxId(id), consensus: `${at}.${String(this.seq).padStart(9, "0")}`, result: opts.result ?? "SUCCESS", name: "CRYPTOTRANSFER", transfers, tokenTransfers: [], feePayer, fee });
    return id;
  }

  /** A transfer with several senders: each [account, amount] pays into `to`. */
  payMany(froms: [string, number][], to: string, at: number): string {
    const id = `${froms[0][0]}@${at}.${String(++this.seq).padStart(9, "0")}`;
    const total = froms.reduce((a, [, n]) => a + n, 0);
    const transfers = [...froms.map(([account, n]) => ({ account, amount: -n })), { account: to, amount: total }];
    if (!this.created.has(to)) this.created.set(to, `${at - 1}.0`);
    this.txs.push({ id: mirrorTxId(id), consensus: `${at}.${String(this.seq).padStart(9, "0")}`, result: "SUCCESS", name: "CRYPTOTRANSFER", transfers, tokenTransfers: [], feePayer: froms[0][0], fee: 0 });
    return id;
  }

  /** An HTS token transfer: `from` sends `amount` units of `token` to `to`, paying a small HBAR fee. */
  payToken(token: string, from: string, to: string, amount: number, at: number): string {
    const id = `${from}@${at}.${String(++this.seq).padStart(9, "0")}`;
    for (const a of [from, to]) if (!this.created.has(a)) this.created.set(a, `${at - 1}.0`);
    this.txs.push({
      id: mirrorTxId(id), consensus: `${at}.${String(this.seq).padStart(9, "0")}`, result: "SUCCESS", name: "CRYPTOTRANSFER",
      transfers: [{ account: from, amount: -1000 }, { account: "0.0.3", amount: 1000 }],
      tokenTransfers: [{ token, account: from, amount: -amount }, { token, account: to, amount }],
      feePayer: from, fee: 1000,
    });
    return id;
  }

  async transaction(id: string) { return this.txs.filter((t) => t.id === mirrorTxId(id)); }
  async accountCreated(a: string) { return this.created.get(a) ?? null; }
  async accountKey(a: string) { return this.keys.get(a) ?? null; }

  private range(a: string, sign: 1 | -1, from: string, to: string, limit: number) {
    const all = this.txs
      .filter((t) => t.result === "SUCCESS" && tsCmp(t.consensus, from) >= 0 && tsCmp(t.consensus, to) <= 0)
      .filter((t) => [...t.transfers, ...t.tokenTransfers].some((x) => x.account === a && Math.sign(x.amount) === sign))
      .sort((x, y) => tsCmp(x.consensus, y.consensus));
    return { txs: all.slice(0, limit), truncated: all.length > limit };
  }
  async credits(a: string, from: string, to: string, limit: number) { return this.range(a, 1, from, to, limit); }
  async debits(a: string, from: string, to: string, limit: number) { return this.range(a, -1, from, to, limit); }
}
