// Publishes one HCS receipt as an ENS subname: npm run ens-publish -- 0.0.11742531#2
// Reads the receipt from the mirror node, checks it was written by PaidBy into PaidBy's topic (both taken from
// the parent name's records), then creates <account number>.<parent> if missing and sets its text records.
import { mirrorGet } from "../src/mirror.js";
import { ensAppLink, parseReceiptRef, publishReceipt, safeError, type MirrorMessage } from "../src/ens.js";

try {
  const [a, b] = process.argv.slice(2);
  if (!a) throw new Error("usage: npm run ens-publish -- <topic>#<sequence>   (e.g. 0.0.11742531#2)");
  const r = await publishReceipt(parseReceiptRef(a, b), { get: (p) => mirrorGet<MirrorMessage>(p), mirrorWaitMs: 30_000, log: console.log });
  // Prints what was written; public RPCs can lag a block, so verify with npm run ens-check.
  console.log(JSON.stringify({ ...r, app: ensAppLink(r.name) }, null, 2));
} catch (e) {
  console.error(`FAIL: ${safeError(e)}`);
  process.exit(1);
}
