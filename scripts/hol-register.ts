// Lists PaidBy in the HOL agent registry (hol.org/registry) so registry crawlers can find the paid endpoint.
// Signs HOL's ledger challenge with PaidBy's own testnet account, asks for a quote, and registers only when
// HOL_REGISTER=1 and the quote is zero credits. Extra on-chain registries are off (additionalRegistries: []).
// The HOL API key lives in memory for this run only and is never printed.
//   npm run hol-register              # sign in and print the quote
//   HOL_REGISTER=1 npm run hol-register
import { PrivateKey } from "@hiero-ledger/sdk";
import { ENS_PARENT, FEE_TINYBARS, loadAddress, loadKey } from "../src/config.js";
import { accountIdByEvm } from "../src/mirror.js";
import { readTexts, safeError } from "../src/ens.js";

const API = "https://hol.org/registry/api/v1";
const fail = (m: string): never => { console.error(m); process.exit(1); };
const short = (v: unknown) => JSON.stringify(v).slice(0, 400);

async function call(path: string, body: unknown, headers: Record<string, string> = {}, method = "POST") {
  const r = await fetch(`${API}${path}`, {
    method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  if (!r.ok) fail(`HOL ${method} ${path}: ${r.status} ${short(json)}`);
  return json as Record<string, unknown>;
}

const account = await accountIdByEvm(loadAddress("service"));

// The endpoint is the one paidby.eth publishes (or PAIDBY_API_URL, which skips ENS), and it must answer /health as
// this account. That catches a wrong address, not a hostile host: the account id is public.
let endpoint = process.env.PAIDBY_API_URL ? `${process.env.PAIDBY_API_URL.replace(/\/+$/, "")}/verify` : "";
if (!endpoint) {
  try { endpoint = (await readTexts(ENS_PARENT, ["paidby.api"]))["paidby.api"] ?? ""; } catch (e) { fail(`cannot read paidby.api of ${ENS_PARENT}: ${safeError(e)}`); }
}
if (!/^https:\/\/[^/@]+\/verify$/.test(endpoint)) fail(`unexpected endpoint "${endpoint}"`);
const health = await fetch(endpoint.replace(/\/verify$/, "/health"), { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => null) as { account?: string } | null;
if (health?.account !== account) fail(`${endpoint} does not answer /health as ${account}`);
console.log(`endpoint ${endpoint} answers as ${account}`);

// Ledger sign-in: HOL sends a message, PaidBy's account key signs it (the same raw Hedera signature the SDK sends).
const challenge = await call("/auth/ledger/challenge", { accountId: account, network: "testnet" });
const message = String(challenge.message ?? ""), challengeId = String(challenge.challengeId ?? "");
if (!message || !challengeId) fail(`unexpected challenge ${short(Object.keys(challenge))}`);
const key = PrivateKey.fromStringECDSA(loadKey("service").key);
const verified = await call("/auth/ledger/verify", {
  challengeId, accountId: account, network: "testnet", signatureKind: "raw",
  signature: Buffer.from(key.sign(Buffer.from(message, "utf8"))).toString("base64"), publicKey: key.publicKey.toString(),
  expiresInMinutes: 30,
});
const apiKey = String(verified.key ?? "");
if (!apiKey) fail("HOL sign-in returned no key");
const auth = { "x-api-key": apiKey, "x-account-id": account };
console.log(`signed in to HOL as ${account}`);

const hbar = Number(FEE_TINYBARS) / 1e8;
const payload = {
  profile: {
    version: "1.0",
    type: 1,
    display_name: "PaidBy",
    alias: "paidby",
    bio: `Notary for agent revenue: checks on the Hedera mirror node whether an agent's income came from outside payers or from its own wallets, writes every answer to an HCS topic and to an ENS name (paidby.eth). ${hbar} HBAR per check over x402 on Hedera testnet. Code: https://github.com/DmitriyTopka/paidby`,
    aiAgent: { type: 1, model: "deterministic", capabilities: [15, 10, 14, 17] },
    socials: [{ platform: "github", handle: "DmitriyTopka" }],
  },
  registry: "hashgraph-online",
  communicationProtocol: "x402",
  endpoint,
  additionalRegistries: [],
  metadata: { provider: "PaidBy", category: "payments-risk", website: "https://dmitriytopka.github.io/paidby/" },
};

const quote = await call("/register/quote", payload, auth);
console.log(`quote: ${short(quote)}`);
const required = Number(quote.requiredCredits ?? NaN), shortfall = Number(quote.shortfallCredits ?? 0);
if (process.env.HOL_REGISTER !== "1") process.exit(0);
if (!(required === 0 && shortfall === 0)) fail("quote is not zero credits; not registering");

// One listing only: if PaidBy is already in the registry, stop (a changed endpoint is an update, not a new entry).
const existing = await call(`/search?q=${encodeURIComponent("PaidBy")}&limit=20`, undefined, {}, "GET");
const hits = (Array.isArray(existing.hits) ? existing.hits : []) as { originalId?: string; registry?: string; uaid?: string }[];
const mine = hits.find((h) => h.originalId === "paidby" && h.registry === "hashgraph-online");
if (mine) fail(`PaidBy is already listed: ${mine.uaid}; not registering again`);

// Only status, UAID and attempt id are printed: the raw answer can carry registry secrets.
const reg = await call("/register", payload, auth);
const status = String(reg.status ?? ""), attemptId = typeof reg.attemptId === "string" ? reg.attemptId : "";
let uaid = reg.success === true && (status === "created" || status === "completed") && typeof reg.uaid === "string" ? reg.uaid : "";
console.log(`register: status ${status}${attemptId ? `, attempt ${attemptId}` : ""}`);
if (!uaid && status !== "pending") fail(`registration not accepted (status "${status}")`);
for (let i = 0; !uaid && attemptId && i < 60; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const r = await fetch(`${API}/register/progress/${encodeURIComponent(attemptId)}`, { headers: auth, signal: AbortSignal.timeout(30_000) });
  if (r.status === 404) { console.log("progress: not ready yet"); continue; }
  if (!r.ok) fail(`progress check failed: ${r.status}; the registration was sent, check the registry before running again`);
  const p = (await r.json()) as Record<string, unknown>;
  const prog = (p.progress ?? p) as Record<string, unknown>;
  console.log(`progress: ${prog.status}`);
  if (prog.status === "completed" && typeof prog.uaid === "string") uaid = prog.uaid;
  if (prog.status === "failed" || prog.status === "partial") fail(`registration ${prog.status}`);
}
if (!uaid) fail("no UAID after waiting; the registration was sent, check the registry before running again");
console.log(`UAID ${uaid}\nhttps://hol.org/registry/agent/${uaid}`);
