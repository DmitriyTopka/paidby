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

// Ethereum Sepolia: PaidBy's ENS names live there. Public RPC by default, override with SEPOLIA_RPC_URL.
export const SEPOLIA_RPC_URL = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
/** PaidBy's parent ENS name; every checked agent gets a subname under it. */
export const ENS_PARENT = process.env.PAIDBY_ENS_PARENT ?? "paidby.eth";

const SEPOLIA_KEY_FILE = process.env.PAIDBY_SEPOLIA_KEY_FILE ?? path.join(KEY_DIR, "ethglobal-sepolia-deployer.json");

/** Loads the Sepolia deployer key. Reads only "address" and "privateKey"; never logs either. */
export function loadSepoliaKey(file = SEPOLIA_KEY_FILE): { address: `0x${string}`; privateKey: `0x${string}` } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Never echo the parser error: it can quote part of the private key.
    throw new Error(`cannot read the Sepolia key file at ${file} (expected {"address", "privateKey"} JSON)`);
  }
  const k = parsed as { address?: unknown; privateKey?: unknown };
  if (typeof k.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(k.address)) throw new Error(`Sepolia key file at ${file} has no valid "address"`);
  if (typeof k.privateKey !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(k.privateKey)) throw new Error(`Sepolia key file at ${file} has no valid "privateKey"`);
  const pk = (k.privateKey.startsWith("0x") ? k.privateKey : `0x${k.privateKey}`) as `0x${string}`;
  return { address: k.address as `0x${string}`, privateKey: pk };
}

/** True when the Sepolia key file exists, so the server can publish ENS subnames. */
export function sepoliaKeyAvailable(): boolean {
  return fs.existsSync(SEPOLIA_KEY_FILE);
}

/** Addresses of PaidBy's own key files that exist on this machine (the service and the demo subject). */
export function ownAccountAddresses(): string[] {
  return (Object.keys(KEY_FILES) as KeyName[]).filter((n) => fs.existsSync(KEY_FILES[n])).map((n) => loadAddress(n));
}
