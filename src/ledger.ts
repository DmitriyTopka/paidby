// The slice of ledger data the checks need, behind an interface so tests can run offline on fixtures.
import { mirrorGet } from "./mirror.js";

export interface Transfer { account: string; amount: number }
export interface Tx {
  id: string; consensus: string; result: string; name: string; transfers: Transfer[];
  /** Account that paid the network fee (the transaction id's account) and the fee it was charged. */
  feePayer: string; fee: number;
}
export interface AccountKey { type: string; key: string }

export interface Ledger {
  /** All records sharing a transaction id (a transfer can carry child records). */
  transaction(id: string): Promise<Tx[]>;
  accountCreated(account: string): Promise<string | null>;
  accountKey(account: string): Promise<AccountKey | null>;
  /** Successful transactions that credited / debited the account, oldest first, within [from, to]. */
  credits(account: string, from: string, to: string, limit: number): Promise<{ txs: Tx[]; truncated: boolean }>;
  debits(account: string, from: string, to: string, limit: number): Promise<{ txs: Tx[]; truncated: boolean }>;
}

/** "0.0.5@1700000000.123" and "0.0.5-1700000000-123" both become the mirror form "0.0.5-1700000000-000000123". */
export function mirrorTxId(id: string): string {
  const m = id.trim().match(/^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/);
  if (!m) throw new Error(`not a Hedera transaction id: ${id}`);
  return `${m[1]}-${m[2]}-${m[3].padStart(9, "0")}`;
}

/** Compare consensus timestamps "seconds.nanos" without float loss. */
export function tsCmp(a: string, b: string): number {
  const [as, an = "0"] = a.split(".");
  const [bs, bn = "0"] = b.split(".");
  if (as.length !== bs.length) return as.length - bs.length;
  if (as !== bs) return as < bs ? -1 : 1;
  const x = an.padEnd(9, "0"), y = bn.padEnd(9, "0");
  return x === y ? 0 : x < y ? -1 : 1;
}

interface MirrorTx { transaction_id: string; consensus_timestamp: string; result: string; name: string; transfers?: Transfer[]; charged_tx_fee?: number }

function toTx(t: MirrorTx): Tx {
  return {
    id: t.transaction_id, consensus: t.consensus_timestamp, result: t.result, name: t.name, transfers: t.transfers ?? [],
    feePayer: t.transaction_id.split("-")[0], fee: t.charged_tx_fee ?? 0,
  };
}

export class MirrorLedger implements Ledger {
  calls = 0;

  private async get<T>(p: string): Promise<T | null> {
    this.calls++;
    return mirrorGet<T>(p);
  }

  async transaction(id: string): Promise<Tx[]> {
    const r = await this.get<{ transactions: MirrorTx[] }>(`/transactions/${mirrorTxId(id)}`);
    return (r?.transactions ?? []).map(toTx);
  }

  async accountCreated(account: string): Promise<string | null> {
    const a = await this.get<{ created_timestamp: string | null }>(`/accounts/${account}`);
    return a?.created_timestamp ?? null;
  }

  async accountKey(account: string): Promise<AccountKey | null> {
    const a = await this.get<{ key: { _type: string; key: string } | null }>(`/accounts/${account}`);
    return a?.key ? { type: a.key._type, key: a.key.key } : null;
  }

  credits(account: string, from: string, to: string, limit: number) { return this.list(account, "credit", from, to, limit); }
  debits(account: string, from: string, to: string, limit: number) { return this.list(account, "debit", from, to, limit); }

  // The mirror node pages through time in windows (about 60 days on testnet) and returns empty pages with a
  // `next` link until the upper bound. So callers pass the account's creation time as `from` and a real `to`,
  // and we stop after MAX_PAGES either way. Running out of pages marks the result as truncated.
  private async list(account: string, type: "credit" | "debit", from: string, to: string, limit: number) {
    const MAX_PAGES = 8;
    const txs: Tx[] = [];
    let pages = 0;
    let next: string | null =
      `/transactions?account.id=${account}&type=${type}&result=success&order=asc&limit=25` +
      `&timestamp=gte:${from}&timestamp=lte:${to}`;
    while (next && txs.length < limit && pages < MAX_PAGES) {
      const r: { transactions: MirrorTx[]; links?: { next: string | null } } | null = await this.get(next);
      pages++;
      if (!r) { next = null; break; }
      txs.push(...r.transactions.map(toTx));
      next = r.links?.next ? r.links.next.replace(/^\/api\/v1/, "") : null;
      const gt = next?.match(/timestamp=gt:([\d.]+)/)?.[1];
      if (gt && tsCmp(gt, to) >= 0) next = null; // the next window starts after our range
    }
    return { txs: txs.slice(0, limit), truncated: txs.length > limit || next !== null };
  }
}
