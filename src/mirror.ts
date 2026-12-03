// Thin read-only client for the Hedera mirror node REST API.
import { MIRROR } from "./config.js";

export async function mirrorGet<T>(p: string): Promise<T | null> {
  const r = await fetch(`${MIRROR}${p}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`mirror ${p}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

export async function accountIdByEvm(evm: string): Promise<string> {
  const a = await mirrorGet<{ account: string }>(`/accounts/${evm}`);
  if (!a) throw new Error(`no Hedera account for ${evm}`);
  return a.account;
}
