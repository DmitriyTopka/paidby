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

export interface KeyFile { evm: string; key: string }

export function loadKey(name: string): KeyFile {
  const file = path.join(KEY_DIR, `ethglobal-precheck-${name}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as KeyFile;
}
