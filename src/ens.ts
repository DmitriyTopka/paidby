// ENS names for PaidBy on Sepolia (ENSv2). The parent name (paidby.eth) carries PaidBy's own pointers; each
// checked agent gets a subname such as 11553308.paidby.eth whose text records are copied from one HCS receipt.
// Nothing here is typed by hand: publish reads the receipt from the mirror node, check reads ENS and the mirror
// node again and compares them.
import { createPublicClient, createWalletClient, encodeFunctionData, http, labelhash, parseAbi, toHex, zeroAddress, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { normalize, packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import { ENS_PARENT, SEPOLIA_RPC_URL, loadSepoliaKey } from "./config.js";
import type { Receipt } from "./hcs.js";

/**
 * ENSv2 contracts on Sepolia, from https://docs.ens.domains/learn/deployments ("Sepolia (ENSv2)"), checked on
 * 05.12.2026 and matching @ensdomains/ensjs 5.4.0. The legacy ENSv1 contracts there are "no longer in use".
 */
export const ENS_SEPOLIA = {
  ethRegistrar: "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3",
  ethRegistry: "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4",
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53F0c60696633855F90b138178Fb40b2b2C",
  userRegistryImpl: "0x0822d199699f0a9D378617817a1439663234a126",
  mockUsdc: "0x240b0316Df57887DBBE58b586508b19e633a14aa",
} as const;

export const ensAbi = {
  ethRegistrar: parseAbi([
    "function isAvailable(string label) view returns (bool)",
    "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
    "function commit(bytes32 commitment)",
    "function commitmentAt(bytes32 commitment) view returns (uint64)",
    "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
  ]),
  registry: parseAbi([
    "function getExpiry(uint256 anyId) view returns (uint64)",
    "function getResolver(string label) view returns (address)",
    "function getSubregistry(string label) view returns (address)",
  ]),
  userRegistry: parseAbi([
    "function initialize((address account, uint256 roleBitmap)[] grants)",
    "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
    "function setParent(address parent, string label)",
    "function getExpiry(uint256 anyId) view returns (uint64)",
  ]),
  resolver: parseAbi([
    "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
    "function setText(bytes name, string key, string value)",
    "function multicall(bytes[] data) returns (bytes[])",
  ]),
  factory: parseAbi([
    "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
    "event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)",
  ]),
  erc20: parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 amount) returns (bool)",
    "function mint(address to, uint256 amount)",
  ]),
} as const;

/** Every role on a fresh proxy (ensjs default for resolvers and registries). */
export const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
// Registry roles a subname owner gets (ENSv2 tutorial: SET_SUBREGISTRY, SET_RESOLVER, their admins, CAN_TRANSFER_ADMIN).
export const SUBNAME_ROLES = (1n << 20n) | ((1n << 20n) << 128n) | (1n << 24n) | ((1n << 24n) << 128n) | ((1n << 28n) << 128n);

/** Text record keys on a subname, in the order they are written and printed. */
export const RECORD_KEYS = ["hedera.account", "paidby.verdict", "paidby.receipt", "paidby.reportSha256", "paidby.checkedAt"] as const;
/** Text record keys on the parent name. */
export const PARENT_KEYS = ["url", "description", "hedera.account", "hedera.topic", "paidby.api"] as const;

export type Records = Record<string, string>;

export interface ReceiptRef { topic: string; sequence: number }

/** "0.0.11742531#2", or topic and sequence as two arguments. */
export function parseReceiptRef(a: string, b?: string): ReceiptRef {
  const [topic, seq] = a.includes("#") ? a.split("#") : [a, b];
  if (!/^\d+\.\d+\.\d+$/.test(topic ?? "") || !/^[1-9]\d*$/.test(seq ?? "")) {
    throw new Error(`receipt reference must look like 0.0.11742531#2, got "${[a, b].filter(Boolean).join(" ")}"`);
  }
  return { topic: topic!, sequence: Number(seq) };
}

export function formatReceiptRef(r: ReceiptRef): string {
  return `${r.topic}#${r.sequence}`;
}

/** ENS label for a Hedera account: its account number, e.g. 0.0.11553308 gives "11553308". */
export function labelFromAccount(account: string): string {
  const m = /^0\.0\.([1-9]\d*)$/.exec(account);
  if (!m) throw new Error(`not a Hedera shard 0 realm 0 account id: "${account}"`);
  return m[1]!;
}

export function subnameFor(account: string, parent = ENS_PARENT): string {
  return `${labelFromAccount(account)}.${parent}`;
}

/** A receipt as read from the mirror node: who wrote it and what it says. */
export interface OnChainReceipt { ref: ReceiptRef; writer: string; receipt: Receipt }

export interface MirrorMessage { message: string; payer_account_id: string; topic_id?: string; sequence_number?: number }

const VERDICTS = new Set(["verified", "unverified", "rejected"]);

/**
 * Decodes a mirror node message and checks it is a PaidBy receipt with every field ENS needs. Accepts both
 * payment formats: {id, checks} (receipts before 1eb515b) and {id, c} (current).
 */
export function decodeReceipt(ref: ReceiptRef, m: MirrorMessage): OnChainReceipt {
  const at = formatReceiptRef(ref);
  if (m.topic_id && m.topic_id !== ref.topic) throw new Error(`mirror node returned topic ${m.topic_id}, asked for ${ref.topic}`);
  if (m.sequence_number !== undefined && m.sequence_number !== ref.sequence) throw new Error(`mirror node returned #${m.sequence_number}, asked for #${ref.sequence}`);
  let r: Partial<Receipt> & { v?: unknown; payments?: unknown };
  try { r = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { throw new Error(`${at} is not JSON`); }
  if (typeof r !== "object" || r === null) throw new Error(`${at} is not a JSON object`);
  if (r.v !== 1) throw new Error(`${at} has receipt version ${JSON.stringify(r.v)}, expected 1`);
  if (r.kind !== "paidby.receipt") throw new Error(`${at} is a "${String(r.kind)}" message, not a paidby.receipt`);
  for (const f of ["subject", "verdict", "reportSha256", "at"] as const) {
    if (typeof r[f] !== "string" || !r[f]) throw new Error(`${at} has no "${f}"`);
  }
  if (!VERDICTS.has(r.verdict!)) throw new Error(`${at} has an unknown verdict "${r.verdict}"`);
  if (!/^[0-9a-f]{64}$/.test(r.reportSha256!)) throw new Error(`${at} has a malformed reportSha256`);
  labelFromAccount(r.subject!);
  const ps = r.payments;
  if (!Array.isArray(ps) || ps.length === 0) throw new Error(`${at} lists no payments`);
  for (const p of ps as { id?: unknown; c?: unknown; checks?: unknown }[]) {
    if (typeof p?.id !== "string" || (typeof p.c !== "string" && typeof p.checks !== "string")) throw new Error(`${at} has a malformed payment entry`);
  }
  return { ref, writer: m.payer_account_id, receipt: r as Receipt };
}

/** Reads one receipt from the mirror node. `get` is mirrorGet from src/mirror.ts, or a fake in tests. */
export async function fetchReceipt(ref: ReceiptRef, get: (p: string) => Promise<MirrorMessage | null>): Promise<OnChainReceipt> {
  const m = await get(`/topics/${ref.topic}/messages/${ref.sequence}`);
  if (!m) throw new Error(`receipt ${formatReceiptRef(ref)} is not on the mirror node`);
  return decodeReceipt(ref, m);
}

/** The subname text records for a receipt. Every value comes from the receipt itself. */
export function recordsFromReceipt(r: OnChainReceipt): Records {
  return {
    "hedera.account": r.receipt.subject,
    "paidby.verdict": r.receipt.verdict,
    "paidby.receipt": formatReceiptRef(r.ref),
    "paidby.reportSha256": r.receipt.reportSha256,
    "paidby.checkedAt": r.receipt.at,
  };
}

/**
 * PaidBy's pointers from the parent name. Both must be set: hedera.account is the only writer of real receipts,
 * hedera.topic the only topic they live in. Throws when either is missing.
 */
export function pinnedFromParent(parentRecords: Records, parent = ENS_PARENT): { account: string; topic: string } {
  const account = parentRecords["hedera.account"] ?? "";
  const topic = parentRecords["hedera.topic"] ?? "";
  if (!account) throw new Error(`${parent} has no hedera.account record`);
  if (!topic) throw new Error(`${parent} has no hedera.topic record`);
  return { account, topic };
}

/** Checks a receipt was written by PaidBy into PaidBy's topic. Returns the problems. */
export function receiptOrigin(onChain: OnChainReceipt, pinned: { account: string; topic: string }, parent = ENS_PARENT): string[] {
  const out: string[] = [];
  if (onChain.ref.topic !== pinned.topic) out.push(`receipt is in topic ${onChain.ref.topic}, not PaidBy's topic ${pinned.topic} (hedera.topic in ${parent})`);
  if (onChain.writer !== pinned.account) out.push(`receipt was written by ${onChain.writer}, not by PaidBy (${pinned.account} in ${parent})`);
  return out;
}

/**
 * Compares what ENS says with the receipt it points to. Returns the problems, an empty list when they agree.
 * `parentRecords` are the parent name's records; a parent without hedera.account or hedera.topic is a problem.
 */
export function findMismatches(name: string, records: Records, onChain: OnChainReceipt, parentRecords: Records, parent = ENS_PARENT): string[] {
  const out: string[] = [];
  try { out.push(...receiptOrigin(onChain, pinnedFromParent(parentRecords, parent), parent)); } catch (e) { out.push((e as Error).message); }
  // A name may only carry receipts of requests the subject signed (C5 pass).
  if (onChain.receipt.signature !== "pass") out.push(`the receipt's request was not signed by the subject (C5 ${String(onChain.receipt.signature)})`);
  const want = recordsFromReceipt(onChain);
  for (const k of RECORD_KEYS) {
    if ((records[k] ?? "") !== want[k]) out.push(`${k}: ENS has "${records[k] ?? ""}", receipt says "${want[k]}"`);
  }
  let expectedName = "";
  try { expectedName = subnameFor(onChain.receipt.subject, parent); } catch (e) { out.push((e as Error).message); }
  if (expectedName && expectedName !== name) out.push(`name ${name} does not belong to the receipt's subject (${expectedName})`);
  return out;
}

export function sepoliaClient(rpc = SEPOLIA_RPC_URL): PublicClient {
  // CCIP-Read is off: the server resolves names that clients send, and an offchain lookup would make it fetch
  // any URL a name's resolver points to (SSRF). PaidBy's own names live fully onchain.
  return createPublicClient({ chain: sepolia, transport: http(rpc), ccipRead: false }) as PublicClient;
}

/** Removes the RPC URL from an error text: it may carry an API key. */
export function scrubRpc(text: string, rpc = SEPOLIA_RPC_URL): string {
  let out = text;
  for (const s of new Set([rpc, rpc.replace(/\/+$/, "")])) if (s) out = out.split(s).join("<SEPOLIA_RPC_URL>");
  return out;
}

/** Error text safe to log or return: no RPC URL, one line, at most 300 characters. */
export function safeError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  return scrubRpc(String(err?.shortMessage ?? err?.message ?? e)).replace(/\s+/g, " ").slice(0, 300);
}

/**
 * Reads text records of a name through the ENS Universal Resolver. A record that is not set comes back as "".
 * Fails closed: an RPC or resolver error throws (without the RPC URL), it never turns into "".
 */
export async function readTexts(name: string, keys: readonly string[], client: PublicClient = sepoliaClient()): Promise<Records> {
  const n = normalize(name);
  const values = await Promise.all(keys.map(async (key) => {
    try {
      return await client.getEnsText({ name: n, key });
    } catch (e) {
      throw new Error(`cannot read "${key}" of ${n} on Sepolia ENS: ${safeError(e)}`);
    }
  }));
  return Object.fromEntries(keys.map((k, i) => [k, values[i] ?? ""]));
}

/** Splits a PaidBy subname into label and parent; the parent must be `parent` (ENS_PARENT by default). */
export function splitSubname(name: string, parent = ENS_PARENT): { name: string; label: string; parent: string } {
  const n = normalize(name);
  const p = normalize(parent);
  if (!n.endsWith(`.${p}`)) throw new Error(`${n} is not a PaidBy name: it must be a subname of ${p}`);
  const label = n.slice(0, -(p.length + 1));
  if (!label || label.includes(".")) throw new Error(`${n} is not a direct subname of ${p}`);
  return { name: n, label, parent: p };
}

export interface PaidByName { name: string; records: Records; parent: string; parentRecords: Records }

/** Reads a PaidBy subname and its parent's pointers from Sepolia ENS. The parent is pinned to ENS_PARENT. */
export async function resolvePaidBy(name: string, client: PublicClient = sepoliaClient(), parent = ENS_PARENT): Promise<PaidByName> {
  const s = splitSubname(name, parent);
  const [records, parentRecords] = await Promise.all([readTexts(s.name, RECORD_KEYS, client), readTexts(s.parent, PARENT_KEYS, client)]);
  return { name: s.name, records, parent: s.parent, parentRecords };
}

export type NameCheck = { ok: true; name: string } | { ok: false; status: 400 | 502; error: string };

/**
 * For POST /verify: an optional ENS name (any parent) must carry the subject's Hedera account in its
 * hedera.account text record. 400 when it does not or the name is malformed, 502 when ENS cannot be read.
 * `readAccount` reads the record (readTexts in the server, a fake in tests).
 */
export async function checkNameForSubject(name: unknown, subject: string, readAccount: (name: string) => Promise<string>): Promise<NameCheck> {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return { ok: false, status: 400, error: "name must be an ENS name like agent.eth" };
  let n: string;
  try { n = normalize(name); } catch { return { ok: false, status: 400, error: "name is not a valid ENS name" }; }
  if (!/^[^.]+(\.[^.]+)+$/.test(n)) return { ok: false, status: 400, error: "name must be an ENS name like agent.eth" };
  let account: string;
  try { account = await readAccount(n); } catch (e) {
    return { ok: false, status: 502, error: `cannot read ${n} on Sepolia ENS; nothing was charged, retry later (${safeError(e)})` };
  }
  if (account !== subject) {
    return { ok: false, status: 400, error: account ? `${n} has hedera.account ${account.slice(0, 100)}, not the subject ${subject}` : `${n} has no hedera.account text record; set it to ${subject}` };
  }
  return { ok: true, name: n };
}

/** DNS wire format of a name: what ENSv2 resolver setters take instead of a namehash. */
export function dnsEncode(name: string): Hex {
  return toHex(packetToBytes(normalize(name)));
}

/** Encoded setText calls for the records that differ from what ENS has now (all of them when `current` is empty). */
export function setTextCalls(name: string, want: Records, current: Records = {}): Hex[] {
  const dns = dnsEncode(name);
  return Object.entries(want)
    .filter(([k, v]) => (current[k] ?? "") !== v)
    .map(([k, v]) => encodeFunctionData({ abi: ensAbi.resolver, functionName: "setText", args: [dns, k, v] }));
}

/** Wallet for the Sepolia deployer. The private key stays inside the viem account object and is never printed. */
export function sepoliaWallet(rpc = SEPOLIA_RPC_URL) {
  const account = privateKeyToAccount(loadSepoliaKey().privateKey);
  return createWalletClient({ account, chain: sepolia, transport: http(rpc) });
}

export function ensAppLink(name: string): string {
  return `https://sepolia.app.ens.domains/${normalize(name)}`;
}

export function etherscanTx(hash: string): string {
  return `https://sepolia.etherscan.io/tx/${hash}`;
}

export interface PublishResult { name: string; receipt: string; created: boolean; records: Records; txs: { step: string; hash: Hex }[] }

/**
 * Publishes one HCS receipt as <account number>.<ENS_PARENT>. Reads the receipt from the mirror node (waiting up
 * to `mirrorWaitMs` for it to appear), refuses it unless PaidBy wrote it into PaidBy's topic (both read from the
 * parent's records), creates the subname if missing and writes only the records that changed.
 */
export async function publishReceipt(
  ref: ReceiptRef,
  opts: { get: (p: string) => Promise<MirrorMessage | null>; mirrorWaitMs?: number; log?: (line: string) => void; parent?: string },
): Promise<PublishResult> {
  const parent = opts.parent ?? ENS_PARENT;
  const log = opts.log ?? (() => {});
  const deadline = Date.now() + (opts.mirrorWaitMs ?? 0);
  let onChain: OnChainReceipt;
  for (;;) {
    try { onChain = await fetchReceipt(ref, opts.get); break; } catch (e) {
      if (!(e as Error).message.includes("not on the mirror node") || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  const pub = sepoliaClient();
  const pinned = pinnedFromParent(await readTexts(parent, PARENT_KEYS, pub), parent);
  const origin = receiptOrigin(onChain, pinned, parent);
  if (origin.length) throw new Error(origin.join("; "));

  const parentLabel = parent.split(".")[0]!;
  if (`${parentLabel}.eth` !== parent) throw new Error(`parent must be a .eth second-level name, got ${parent}`);
  const [resolver, subregistry, parentExpiry] = await Promise.all([
    pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getResolver", args: [parentLabel] }),
    pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getSubregistry", args: [parentLabel] }),
    pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getExpiry", args: [BigInt(labelhash(parentLabel))] }),
  ]);
  if (resolver === zeroAddress || subregistry === zeroAddress) throw new Error(`${parent} has no resolver or subname registry; run npm run ens-setup first`);

  const wallet = sepoliaWallet();
  const label = labelFromAccount(onChain.receipt.subject);
  const name = `${label}.${parent}`;
  const txs: PublishResult["txs"] = [];
  const send = async (step: string, req: Parameters<typeof wallet.writeContract>[0]) => {
    const hash = await wallet.writeContract(req);
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`${step} reverted: ${etherscanTx(hash)}`);
    log(`${step}: ${etherscanTx(hash)}`);
    txs.push({ step, hash });
  };

  const now = BigInt(Math.floor(Date.now() / 1000));
  const subExpiry = await pub.readContract({ address: subregistry, abi: ensAbi.userRegistry, functionName: "getExpiry", args: [BigInt(labelhash(label))] });
  const exists = subExpiry > now;
  if (!exists) {
    // Subnames live as long as the parent. PaidBy keeps ownership: the records are its attestation, not the agent's.
    await send(`create ${name}`, { address: subregistry, abi: ensAbi.userRegistry, functionName: "register", args: [label, wallet.account.address, zeroAddress, resolver, SUBNAME_ROLES, parentExpiry], account: wallet.account, chain: wallet.chain });
  }
  // Only receipts of requests the subject signed (C5 pass) may change the subject's name.
  if (onChain.receipt.signature !== "pass") throw new Error(`${formatReceiptRef(ref)}: the subject did not sign this request (C5 ${String(onChain.receipt.signature)}), so it does not update ${name}`);
  const want = recordsFromReceipt(onChain);
  const calls = setTextCalls(name, want, exists ? await readTexts(name, RECORD_KEYS, pub) : {});
  if (calls.length) await send(`set ${name} records`, { address: resolver, abi: ensAbi.resolver, functionName: "multicall", args: [calls], account: wallet.account, chain: wallet.chain });
  else log(`${name}: records already match the receipt`);
  return { name, receipt: formatReceiptRef(ref), created: !exists, records: want, txs };
}

// One publish at a time: they all come from the same Sepolia account, and parallel sends would fight over nonces.
// Bounded: past MAX_PENDING jobs a publish is dropped with an error (the receipt on HCS stays the source of truth
// and `npm run ens-publish` can catch the name up later).
let publishQueue: Promise<unknown> = Promise.resolve();
let pending = 0;
export const MAX_PENDING = 20;
export function queuePublish(ref: ReceiptRef, opts: Parameters<typeof publishReceipt>[1]): Promise<PublishResult> {
  if (pending >= MAX_PENDING) return Promise.reject(new Error(`ENS publish queue full (${MAX_PENDING}); run ens-publish later`));
  pending++;
  const next = publishQueue.then(() => publishReceipt(ref, opts)).finally(() => { pending--; });
  publishQueue = next.catch(() => {});
  return next;
}
