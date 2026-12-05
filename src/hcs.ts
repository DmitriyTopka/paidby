// Receipts on Hedera Consensus Service. Every paid verification leaves one public message in PaidBy's topic:
// who was checked, which payments, the verdict, each check's status and a SHA-256 of the full report the
// client received. Anyone can read the topic on the mirror node and match a report against its receipt.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AccountId, Client, PrivateKey, TopicCreateTransaction, TopicId, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import type { Report } from "./checks.js";

export interface ReceiptInput {
  report: Report;
  feeTinybars: string;
  checkedAt: string;
  /** The JSON body the client receives, without the "receipt" field. Its SHA-256 goes into the receipt. */
  body: unknown;
  /** Hedera id of the client's x402 payment for this check. It settles after the answer is sent, so anyone can
   * look it up on the mirror node to see whether this receipt was paid for. */
  paidWith: string;
}

/** The message written to HCS. No free text from the client goes in, only ids, statuses and a hash.
 * Kept under 1024 bytes (one HCS chunk) for the maximum of 10 payments; see the test. */
export interface Receipt {
  v: 1;
  kind: "paidby.receipt";
  subject: string;
  verdict: Report["verdict"];
  /** Per payment: its id and checks C1-C4, C6 in that order, one letter each: p pass, f fail, u unknown, - not run. */
  payments: { id: string; c: string }[];
  /** C5, the subject's signed consent, is checked once per request. */
  signature: string;
  fee: string;
  paidWith: string;
  at: string;
  reportSha256: string;
}

const LETTER: Record<string, string> = { pass: "p", fail: "f", unknown: "u" };
const ORDER = ["C1", "C2", "C3", "C4", "C6"];

/**
 * SHA-256 of the response body as JSON. A client checks a report by deleting its "receipt" field and hashing
 * JSON.stringify of the rest: JSON.parse keeps key order, so the bytes match what the server hashed.
 */
export function reportHash(body: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

export function buildReceipt(r: ReceiptInput): Receipt {
  return {
    v: 1,
    kind: "paidby.receipt",
    subject: r.report.subject,
    verdict: r.report.verdict,
    payments: r.report.payments.map((p) => ({
      id: p.payment,
      c: ORDER.map((id) => LETTER[p.checks.find((c) => c.id === id)?.status ?? ""] ?? "-").join(""),
    })),
    signature: r.report.signature.status,
    fee: r.feeTinybars,
    paidWith: r.paidWith,
    at: r.checkedAt,
    reportSha256: reportHash(r.body),
  };
}

export interface Posted { topic: string; sequence: number; transaction: string; hashscan: string }

export interface Notary {
  readonly topic: string;
  post(message: object): Promise<Posted>;
}

export function hashscanTopic(topic: string, sequence?: number): string {
  return `https://hashscan.io/testnet/topic/${topic}${sequence ? `?s=${sequence}` : ""}`;
}

/**
 * Opens PaidBy's topic, creating it on first run. The topic id is kept in data/topic.txt (or PAIDBY_TOPIC).
 * Only the service key can submit, so nobody else can write receipts in PaidBy's name.
 */
export async function openNotary(account: string, ecdsaKey: string, topicFile: string): Promise<Notary> {
  const key = PrivateKey.fromStringECDSA(ecdsaKey);
  const client = Client.forTestnet().setOperator(AccountId.fromString(account), key);
  let topic = process.env.PAIDBY_TOPIC ?? (fs.existsSync(topicFile) ? fs.readFileSync(topicFile, "utf8").trim() : "");
  if (!topic) {
    const tx = await new TopicCreateTransaction()
      .setTopicMemo("PaidBy receipts: one message per paid verification")
      .setSubmitKey(key.publicKey)
      .setAdminKey(key.publicKey)
      .execute(client);
    const receipt = await tx.getReceipt(client);
    topic = receipt.topicId!.toString();
    fs.mkdirSync(path.dirname(topicFile), { recursive: true });
    fs.writeFileSync(topicFile, topic + "\n");
  }
  const topicId = TopicId.fromString(topic);
  return {
    topic,
    async post(message: object): Promise<Posted> {
      const text = JSON.stringify(message);
      if (Buffer.byteLength(text) > 1024) throw new Error("receipt longer than one HCS chunk");
      const submit = (async () => {
        const tx = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(text).execute(client);
        return { tx, receipt: await tx.getReceipt(client) };
      })();
      // The client's signed payment has a short validity window; do not hold the answer for a slow write.
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("HCS write took over 10 s")), 10_000).unref());
      const { tx, receipt } = await Promise.race([submit, timeout]);
      const sequence = Number(receipt.topicSequenceNumber);
      return { topic, sequence, transaction: tx.transactionId.toString(), hashscan: hashscanTopic(topic, sequence) };
    },
  };
}

/**
 * Checks a report against its public receipt: reads the HCS message from the mirror node and compares the hash.
 * Returns null when the receipt matches, or what is wrong.
 */
export async function checkReceipt(
  received: { receipt?: { topic?: string; sequence?: number } } & Record<string, unknown>,
  get: (p: string) => Promise<{ message: string; payer_account_id: string } | null>,
  pinned: { topic: string; writer: string },
): Promise<string | null> {
  const { receipt, ...body } = received;
  if (!receipt?.topic || !receipt.sequence) return "the report has no receipt";
  // The topic and writer come from the caller (published in the README and in paidby.eth), never from the
  // report, so a look-alike server with its own topic cannot pass.
  if (receipt.topic !== pinned.topic) return `receipt is in topic ${receipt.topic}, not PaidBy's ${pinned.topic}`;
  const expectedWriter = pinned.writer;
  const m = await get(`/topics/${receipt.topic}/messages/${receipt.sequence}`);
  if (!m) return `receipt ${receipt.topic}#${receipt.sequence} is not on the mirror node yet`;
  if (m.payer_account_id !== expectedWriter) return `receipt was written by ${m.payer_account_id}, not by PaidBy (${expectedWriter})`;
  let onChain: Partial<Receipt>;
  try { onChain = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { return "receipt is not PaidBy JSON"; }
  if (onChain.reportSha256 !== reportHash(body)) return "the report differs from the one PaidBy recorded";
  return null;
}

/** PaidBy's published topic and account. Clients pin these instead of trusting what a report says. */
export const PAIDBY_TOPIC = process.env.PAIDBY_TOPIC ?? "0.0.11742531";
export const PAIDBY_ACCOUNT = process.env.PAIDBY_ACCOUNT ?? "0.0.11553311";
