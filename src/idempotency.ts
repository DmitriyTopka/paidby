// Idempotency-Key for POST /verify. A client that retries a request it already paid for (same key, same body)
// gets the stored answer back without paying again: the replay is served before the x402 middleware, so no new
// payment is asked for and nothing settles. The stored entry is keyed by the key and the body together, so two
// clients that pick the same key never see each other's answer, and a new body under an old key is a new check.
// Answers live in memory for a day; after a restart a retry is a new, paid check.
import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const DAY_MS = 24 * 60 * 60 * 1000;
// A request still marked as running after this long is treated as gone (its end was never seen).
const STALE_MS = 5 * 60 * 1000;
const KEY = /^[\x21-\x7e]{1,255}$/;

export const bodyHash = (body: unknown) => createHash("sha256").update(JSON.stringify(body ?? null)).digest("hex");

export class IdempotencyStore {
  private done = new Map<string, { at: number; body: unknown }>();
  private running = new Map<string, number>();

  constructor(private ttlMs = DAY_MS, private max = 1000) {}

  /** What to do with a request: serve a stored answer, wait for one in flight, or run it (and then call finish). */
  check(id: string, now = Date.now()): { kind: "replay"; body: unknown } | { kind: "busy" } | { kind: "run" } {
    const e = this.done.get(id);
    if (e && now - e.at > this.ttlMs) this.done.delete(id);
    else if (e) return { kind: "replay", body: e.body };
    const started = this.running.get(id);
    if (started !== undefined && now - started < STALE_MS) return { kind: "busy" };
    this.running.set(id, now);
    return { kind: "run" };
  }

  /** Called when the response is finally written; stores the answer only if it was paid for. */
  finish(id: string, paid: boolean, body: unknown, now = Date.now()) {
    this.running.delete(id);
    if (!paid || body === undefined) return;
    if (this.done.size >= this.max) {
      for (const [k, v] of this.done) if (now - v.at > this.ttlMs) this.done.delete(k);
      if (this.done.size >= this.max) this.done.delete(this.done.keys().next().value as string);
    }
    this.done.set(id, { at: now, body });
  }
}

/**
 * Express middleware; mount it before the payment middleware. Requests without the header pass through untouched.
 * The answer is stored from res.end, not from the 'close' event: x402 holds the response back until settlement and
 * then calls the res.end this middleware wrapped, with status 200 and a PAYMENT-RESPONSE header only if the payment
 * settled. That happens whether or not the client is still connected, so a client that hangs up is neither charged
 * twice on its retry nor given an answer whose payment failed.
 */
export function idempotency(store: IdempotencyStore) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.header("idempotency-key");
    if (key === undefined) return next();
    if (!KEY.test(key)) {
      res.status(400).json({ error: "Idempotency-Key must be 1-255 visible ASCII characters" });
      return;
    }
    const id = `${key}\n${bodyHash(req.body)}`;
    const c = store.check(id);
    if (c.kind === "replay") {
      res.setHeader("Idempotent-Replayed", "true");
      res.json(c.body);
      return;
    }
    if (c.kind === "busy") {
      res.status(409).json({ error: "a request with this Idempotency-Key is still running; retry in a few seconds" });
      return;
    }
    let sent: unknown;
    const json = res.json.bind(res);
    res.json = (b: unknown) => { sent = b; return json(b); };
    const end = res.end.bind(res) as (...a: unknown[]) => Response;
    let ended = false;
    res.end = ((...a: unknown[]) => {
      if (!ended) {
        ended = true;
        const paid = res.statusCode === 200 && Boolean(res.getHeader("payment-response") ?? res.getHeader("x-payment-response"));
        store.finish(id, paid, sent);
      }
      return end(...a);
    }) as Response["end"];
    next();
  };
}
