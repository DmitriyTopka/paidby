// PaidBy's own books, read from the ledger rather than written by hand: every HBAR that came into or left the
// service account, split into income from outside payers, money between PaidBy's own accounts, and costs.
import { tsCmp, type Ledger, type Tx } from "./ledger.js";

export interface Books {
  account: string;
  from: string;
  to: string;
  /** All amounts in tinybars. */
  incomeOutside: number;
  incomeOwn: number;
  /** Credits with no ordinary sender, e.g. staking rewards from 0.0.800. */
  incomeOther: number;
  /** Fees for HCS receipts (topic creation and messages). */
  costHcs: number;
  /** Everything else that left the account: transfers out and their fees. */
  costOther: number;
  /** Outside income minus every cost (HCS and other). Costs include receipts for our own demo checks. */
  netOutside: number;
  outsidePayers: string[];
  transactions: number;
  /** The ledger had more history than one read covers; totals then cover only what was read. */
  truncated: boolean;
  /** Only successful transactions are read; fees of failed ones are not counted. */
  note: string;
}

// Node, fee and reward accounts (0.0.3, 0.0.98, 0.0.800, ...) are not counterparties.
const isSystem = (a: string) => Number(a.split(".")[2]) <= 1000;

const HCS = new Set(["CONSENSUSSUBMITMESSAGE", "CONSENSUSCREATETOPIC", "CONSENSUSUPDATETOPIC"]);

/** Pure part, tested offline. `txs` may contain duplicates (a transfer is both a credit and a debit). */
export function booksFrom(account: string, txs: Tx[], own: Set<string>, from: string, to: string, truncated: boolean): Books {
  const seen = new Set<string>();
  const b: Books = {
    account, from, to, incomeOutside: 0, incomeOwn: 0, incomeOther: 0, costHcs: 0, costOther: 0, netOutside: 0,
    outsidePayers: [], transactions: 0, truncated, note: "successful transactions only; fees of failed transactions are not counted",
  };
  const payers = new Set<string>();
  for (const t of [...txs].sort((x, y) => tsCmp(x.consensus, y.consensus))) {
    const k = `${t.id}/${t.consensus}`;
    if (seen.has(k) || t.result !== "SUCCESS") continue;
    seen.add(k);
    const net = t.transfers.filter((x) => x.account === account).reduce((s, x) => s + x.amount, 0);
    if (net === 0) continue;
    b.transactions++;
    if (net > 0) {
      // The payer is whoever sent the most in this transaction (a facilitator may also chip in the fee).
      const senders = t.transfers.filter((x) => x.amount < 0 && x.account !== account && !isSystem(x.account));
      const payer = senders.sort((x, y) => x.amount - y.amount)[0]?.account;
      if (!payer) b.incomeOther += net;
      else if (!own.has(payer)) { b.incomeOutside += net; payers.add(payer); } else b.incomeOwn += net;
    } else if (HCS.has(t.name)) b.costHcs += -net;
    else b.costOther += -net;
  }
  b.outsidePayers = [...payers];
  b.netOutside = b.incomeOutside - b.costHcs - b.costOther;
  return b;
}

export async function readBooks(ledger: Ledger, account: string, own: Set<string>, now: string): Promise<Books> {
  const created = (await ledger.accountCreated(account)) ?? "0.0";
  const LIMIT = 1000;
  const [c, d] = await Promise.all([ledger.credits(account, created, now, LIMIT), ledger.debits(account, created, now, LIMIT)]);
  return booksFrom(account, [...c.txs, ...d.txs], own, created, now, c.truncated || d.truncated);
}
