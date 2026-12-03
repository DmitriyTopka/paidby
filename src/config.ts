// Runtime config. Keys live outside the repo (~/.keys by default) and are never logged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NETWORK = "hedera:testnet" as const;
export const MIRROR = process.env.MIRROR_URL ?? "https://testnet.mirrornode.hedera.com/api/v1";
export const FACILITATOR = process.env.FACILITATOR_URL ?? "https://api.testnet.blocky402.com";
export const PORT = Number(process.env.PORT ?? 4402);
// Fee for one verification, in tinybars (1 HBAR = 100,000,000 tinybars).
export const FEE_TINYBARS = process.env.FEE_TINYBARS ?? "10000000";

const KEY_DIR = process.env.PAIDBY_KEY_DIR ?? path.join(os.homedir(), ".keys");

// Key file format: {"evm": "0x<20-byte address>", "key": "<hex ECDSA secp256k1 private key>"}.
export interface KeyFile { evm: string; key: string }

export type KeyName = "service" | "demo-subject";

const KEY_FILES: Record<KeyName, string> = {
  service: process.env.PAIDBY_SERVICE_KEY_FILE ?? path.join(KEY_DIR, "paidby-service.json"),
  "demo-subject": process.env.PAIDBY_SUBJECT_KEY_FILE ?? path.join(KEY_DIR, "paidby-demo-subject.json"),
};

export function loadKey(name: KeyName): KeyFile {
  const file = KEY_FILES[name];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Never echo the parser error: it can quote part of the private key.
    throw new Error(`cannot read key file for "${name}" at ${file} (expected {"evm", "key"} JSON)`);
  }
  const k = parsed as Partial<KeyFile>;
  if (typeof k.evm !== "string" || typeof k.key !== "string") {
    throw new Error(`key file for "${name}" at ${file} must have string fields "evm" and "key"`);
  }
  return { evm: k.evm, key: k.key };
}

// The service only needs its public address; the private key stays unused in memory scope.
export function loadAddress(name: KeyName): string {
  return loadKey(name).evm;
}

/** Addresses of PaidBy's own key files that exist on this machine (the service and the demo subject). */
export function ownAccountAddresses(): string[] {
  return (Object.keys(KEY_FILES) as KeyName[]).filter((n) => fs.existsSync(KEY_FILES[n])).map((n) => loadAddress(n));
}
