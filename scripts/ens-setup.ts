// One-time setup of PaidBy's parent ENS name on Sepolia (ENSv2), safe to run again.
// 1. Deploys a PermissionedResolver and a UserRegistry (for subnames) through the VerifiableFactory.
// 2. Registers the parent name through the ENSv2 ETHRegistrar (commit, wait 60 s, register). Sepolia ENSv2 is paid
//    in its MockUSDC test token, which anyone can mint; it has no value.
// 3. Writes the parent's text records: url, description and the Hedera pointers. The Hedera account comes from
//    the service key file (looked up on the mirror node), the topic from data/topic.txt or PAIDBY_TOPIC.
import crypto from "node:crypto";
import fs from "node:fs";
import { formatEther, formatUnits, labelhash, parseEventLogs, zeroAddress, zeroHash, encodeFunctionData, encodeAbiParameters, keccak256, type Hex } from "viem";
import { ENS_PARENT, loadAddress } from "../src/config.js";
import { accountIdByEvm } from "../src/mirror.js";
import { ALL_ROLES, ENS_SEPOLIA, PARENT_KEYS, ensAbi, safeError, ensAppLink, etherscanTx, readTexts, sepoliaClient, sepoliaWallet, setTextCalls } from "../src/ens.js";

// Errors print without the RPC URL, which may carry an API key.
process.on("uncaughtException", (e) => { console.error(`FAIL: ${safeError(e)}`); process.exit(1); });

const YEAR = 31_536_000n;
const pub = sepoliaClient();
const wallet = sepoliaWallet();
const me = wallet.account.address;
const label = ENS_PARENT.split(".")[0]!;
if (`${label}.eth` !== ENS_PARENT) throw new Error(`parent must be a .eth second-level name, got ${ENS_PARENT}`);

const txs: { step: string; hash: Hex }[] = [];
async function send(step: string, req: Parameters<typeof wallet.writeContract>[0]): Promise<Hex> {
  const hash = await wallet.writeContract(req);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${step} reverted: ${etherscanTx(hash)}`);
  console.log(`${step}: ${etherscanTx(hash)}`);
  txs.push({ step, hash });
  return hash;
}

async function deployProxy(step: string, impl: Hex, data: Hex): Promise<Hex> {
  const salt = BigInt(`0x${crypto.randomBytes(32).toString("hex")}`);
  const hash = await send(step, { address: ENS_SEPOLIA.verifiableFactory, abi: ensAbi.factory, functionName: "deployProxy", args: [impl, salt, data], account: wallet.account, chain: wallet.chain });
  const r = await pub.getTransactionReceipt({ hash });
  const ev = parseEventLogs({ abi: ensAbi.factory, logs: r.logs, eventName: "ProxyDeployed" })[0];
  if (!ev) throw new Error(`${step}: no ProxyDeployed event`);
  return ev.args.proxyAddress;
}

const balance = await pub.getBalance({ address: me });
console.log(`deployer ${me}: ${formatEther(balance)} Sepolia ETH`);
if (balance < 2_000_000_000_000_000n) throw new Error("less than 0.002 Sepolia ETH; stopping");

const id = BigInt(labelhash(label));
const now = BigInt(Math.floor(Date.now() / 1000));
let expiry = await pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getExpiry", args: [id] });

if (expiry > now) {
  console.log(`${ENS_PARENT} already registered, expires ${new Date(Number(expiry) * 1000).toISOString()}`);
} else {
  const available = await pub.readContract({ address: ENS_SEPOLIA.ethRegistrar, abi: ensAbi.ethRegistrar, functionName: "isAvailable", args: [label] });
  if (!available) throw new Error(`${ENS_PARENT} is not available on Sepolia ENSv2; set PAIDBY_ENS_PARENT to another name`);

  const resolver = await deployProxy("deploy resolver", ENS_SEPOLIA.permissionedResolverImpl,
    encodeFunctionData({ abi: ensAbi.resolver, functionName: "initialize", args: [[{ account: me, roleBitmap: ALL_ROLES }], []] }));
  const subregistry = await deployProxy("deploy subname registry", ENS_SEPOLIA.userRegistryImpl,
    encodeFunctionData({ abi: ensAbi.userRegistry, functionName: "initialize", args: [[{ account: me, roleBitmap: ALL_ROLES }]] }));
  console.log(`resolver ${resolver}, subname registry ${subregistry}`);

  const [base, premium] = await pub.readContract({ address: ENS_SEPOLIA.ethRegistrar, abi: ensAbi.ethRegistrar, functionName: "getRegisterPrice", args: [label, YEAR, ENS_SEPOLIA.mockUsdc] });
  const price = base + premium;
  console.log(`price for one year: ${formatUnits(price, 6)} MockUSDC`);
  const usdc = await pub.readContract({ address: ENS_SEPOLIA.mockUsdc, abi: ensAbi.erc20, functionName: "balanceOf", args: [me] });
  if (usdc < price) await send("mint MockUSDC test token", { address: ENS_SEPOLIA.mockUsdc, abi: ensAbi.erc20, functionName: "mint", args: [me, price - usdc], account: wallet.account, chain: wallet.chain });
  const allowance = await pub.readContract({ address: ENS_SEPOLIA.mockUsdc, abi: ensAbi.erc20, functionName: "allowance", args: [me, ENS_SEPOLIA.ethRegistrar] });
  if (allowance < price) await send("approve registrar", { address: ENS_SEPOLIA.mockUsdc, abi: ensAbi.erc20, functionName: "approve", args: [ENS_SEPOLIA.ethRegistrar, price], account: wallet.account, chain: wallet.chain });

  // Commitment layout from the ENSv2 ETHRegistrar (same as ensjs makeL2Commitment).
  const secret = `0x${crypto.randomBytes(32).toString("hex")}` as Hex;
  const commitment = keccak256(encodeAbiParameters(
    [{ type: "string" }, { type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "bytes32" }],
    [label, me, secret, subregistry, resolver, YEAR, zeroHash]));
  await send("commit", { address: ENS_SEPOLIA.ethRegistrar, abi: ensAbi.ethRegistrar, functionName: "commit", args: [commitment], account: wallet.account, chain: wallet.chain });
  const at = await pub.readContract({ address: ENS_SEPOLIA.ethRegistrar, abi: ensAbi.ethRegistrar, functionName: "commitmentAt", args: [commitment] });
  // MIN_COMMITMENT_AGE is 60 s; wait until a block is at least 65 s past the commit.
  for (;;) {
    const block = await pub.getBlock();
    if (block.timestamp >= at + 65n) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  await send("register", { address: ENS_SEPOLIA.ethRegistrar, abi: ensAbi.ethRegistrar, functionName: "register", args: [label, me, secret, subregistry, resolver, YEAR, ENS_SEPOLIA.mockUsdc, zeroHash], account: wallet.account, chain: wallet.chain });
  // Tell the subname registry where it hangs, so its names have a canonical parent.
  await send("set subname registry parent", { address: subregistry, abi: ensAbi.userRegistry, functionName: "setParent", args: [ENS_SEPOLIA.ethRegistry, label], account: wallet.account, chain: wallet.chain });
  expiry = await pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getExpiry", args: [id] });
}

const resolver = await pub.readContract({ address: ENS_SEPOLIA.ethRegistry, abi: ensAbi.registry, functionName: "getResolver", args: [label] });
if (resolver === zeroAddress) throw new Error(`${ENS_PARENT} has no resolver`);

const topic = process.env.PAIDBY_TOPIC ?? fs.readFileSync(process.env.PAIDBY_TOPIC_FILE ?? "data/topic.txt", "utf8").trim();
const want: Record<string, string> = {
  url: "https://github.com/DmitriyTopka/paidby",
  description: "PaidBy checks on Hedera that an agent's revenue came from outside payers and writes a public receipt to HCS. Subnames carry the verdict for each checked agent.",
  "hedera.account": await accountIdByEvm(loadAddress("service")),
  "hedera.topic": topic,
};
// paidby.api: where agents call PaidBy. Only written after the URL answers /health as this PaidBy account,
// so the record never points at something else.
const api = process.env.PAIDBY_API_URL;
if (api) {
  const base = api.replace(/\/+$/, "");
  const h = (await fetch(`${base}/health`).then((r) => r.json()).catch(() => null)) as { account?: string; receiptsTopic?: string } | null;
  if (!h || h.account !== want["hedera.account"] || h.receiptsTopic !== topic) throw new Error(`${base}/health does not answer as PaidBy ${want["hedera.account"]} with topic ${topic}`);
  want["paidby.api"] = `${base}/verify`;
}
const current = await readTexts(ENS_PARENT, PARENT_KEYS, pub);
const calls = setTextCalls(ENS_PARENT, want, current);
if (calls.length) await send("set parent records", { address: resolver, abi: ensAbi.resolver, functionName: "multicall", args: [calls], account: wallet.account, chain: wallet.chain });
else console.log("parent records already up to date");

console.log(JSON.stringify({ name: ENS_PARENT, expires: new Date(Number(expiry) * 1000).toISOString(), resolver, records: want, app: ensAppLink(ENS_PARENT), txs }, null, 2));
