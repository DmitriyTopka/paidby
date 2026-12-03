// One payment signature buys one verification. A repeated signature is refused before any work runs,
// so checks and later side effects (HCS receipts, ENS records) never run twice for one fee.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RequestHandler } from "express";

export class ReplayGuard {
  private seen = new Set<string>();

  constructor(private file?: string) {
    if (file && fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, "utf8").split("\n")) if (line) this.seen.add(line.trim());
    }
  }

  static digest(header: string): string {
    return crypto.createHash("sha256").update(header).digest("hex");
  }

  /** Returns true the first time a header is seen, false on every repeat. */
  claim(header: string): boolean {
    const d = ReplayGuard.digest(header);
    if (this.seen.has(d)) return false;
    this.seen.add(d);
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, d + "\n");
    }
    return true;
  }

  middleware(): RequestHandler {
    return (req, res, next) => {
      const header = req.header("payment-signature") ?? req.header("x-payment");
      if (header && !this.claim(header)) {
        res.status(409).json({ error: "this payment was already used; sign a new one" });
        return;
      }
      next();
    };
  }
}
