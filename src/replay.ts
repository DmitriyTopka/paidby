// One payment buys one verification. The key is the Hedera transaction id inside the signed payment,
// not the raw header, so re-encoding the same payment cannot get past it. The claim is made inside the
// /verify handler, which x402 runs only after it has verified the payment, so junk headers never reach the
// store. A repeat gets 409; because that is >= 400, x402 cancels the duplicate's settlement.
import fs from "node:fs";
import path from "node:path";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { Transaction } from "@hiero-ledger/sdk";

/** Transaction id of the Hedera transfer inside an x402 payment header, or null if it is not one. */
export function paymentKey(header: string): string | null {
  try {
    const p = decodePaymentSignatureHeader(header) as { payload?: { transaction?: unknown } };
    const b64 = p.payload?.transaction;
    if (typeof b64 !== "string" || b64 === "") return null;
    const id = Transaction.fromBytes(Buffer.from(b64, "base64")).transactionId;
    return id ? id.toString() : null;
  } catch {
    return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class ReplayGuard {
  // key -> time claimed. Hedera transactions expire within minutes, so a day of memory is plenty.
  private seen = new Map<string, number>();

  constructor(private file?: string, private ttlMs = DAY_MS) {
    if (file && fs.existsSync(file)) {
      const now = Date.now();
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        const [key, at] = line.trim().split(" ");
        if (!key) continue;
        if (at === "released") this.seen.delete(key);
        else if (now - Number(at) < ttlMs) this.seen.set(key, Number(at));
      }
    }
  }

  /** True the first time a key is claimed, false on every repeat within the ttl. */
  claim(key: string, now = Date.now()): boolean {
    for (const [k, at] of this.seen) if (now - at >= this.ttlMs) this.seen.delete(k);
    if (this.seen.has(key)) return false;
    if (this.file) {
      // Persist before answering: if the write fails, the claim fails too (fail closed), and the
      // caller refuses the request, which makes x402 cancel the settlement.
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${key} ${now}\n`);
    }
    this.seen.set(key, now);
    return true;
  }

  /**
   * Gives a claim back when the verification could not run (mirror node down). x402 cancels the settlement on
   * our error answer, so the client may send the same payment again.
   */
  release(key: string): void {
    if (!this.seen.delete(key)) return;
    if (this.file) fs.appendFileSync(this.file, `${key} released\n`);
  }
}
