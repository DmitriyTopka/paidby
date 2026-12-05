// Reads a PaidBy ENS name and checks it against the HCS receipt it points to: npm run ens-check -- 11553308.paidby.eth
// The parent is pinned to ENS_PARENT (paidby.eth, or PAIDBY_ENS_PARENT). Exit code 0 when ENS and the receipt
// agree, 1 when they do not or anything cannot be read.
import { mirrorGet } from "../src/mirror.js";
import { ensAppLink, fetchReceipt, findMismatches, parseReceiptRef, resolvePaidBy, safeError, type MirrorMessage } from "../src/ens.js";

try {
  const name = process.argv[2];
  if (!name) throw new Error("usage: npm run ens-check -- <name>   (e.g. 11553308.paidby.eth)");
  const r = await resolvePaidBy(name);
  console.log(`${r.name}  ${ensAppLink(r.name)}`);
  for (const [k, v] of Object.entries(r.records)) console.log(`  ${k.padEnd(20)} ${v || "(not set)"}`);
  console.log(`${r.parent}`);
  for (const [k, v] of Object.entries(r.parentRecords)) console.log(`  ${k.padEnd(20)} ${v || "(not set)"}`);

  if (!r.records["paidby.receipt"]) throw new Error(`${r.name} has no paidby.receipt record`);
  const ref = parseReceiptRef(r.records["paidby.receipt"]);
  const onChain = await fetchReceipt(ref, (p) => mirrorGet<MirrorMessage>(p));
  console.log(`receipt ${r.records["paidby.receipt"]} on the mirror node: written by ${onChain.writer}, verdict ${onChain.receipt.verdict}, reportSha256 ${onChain.receipt.reportSha256}`);
  const problems = findMismatches(r.name, r.records, onChain, r.parentRecords, r.parent);
  if (problems.length) {
    console.log("MISMATCH");
    for (const p of problems) console.log(`  - ${p}`);
    process.exit(1);
  }
  console.log("OK: ENS records match the HCS receipt (writer, topic, verdict, hash, subject, time)");
} catch (e) {
  console.error(`FAIL: ${safeError(e)}`);
  process.exit(1);
}
