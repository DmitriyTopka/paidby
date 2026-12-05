// Prints PaidBy's books from the ledger. With --post it also writes them to the receipts topic as a
// "paidby.books" message, so the books have a public, timestamped record next to the receipts.
import { loadKey, ownAccountAddresses } from "../src/config.js";
import { accountIdByEvm } from "../src/mirror.js";
import { MirrorLedger } from "../src/ledger.js";
import { readBooks } from "../src/books.js";
import { openNotary } from "../src/hcs.js";

const account = await accountIdByEvm(loadKey("service").evm);
// Same own-account list as the server (C6): the key files on this machine plus PAIDBY_OWN_ACCOUNTS.
const own = new Set<string>([account, ...(process.env.PAIDBY_OWN_ACCOUNTS ?? "").split(",").filter(Boolean)]);
for (const evm of ownAccountAddresses()) own.add(await accountIdByEvm(evm));
const books = await readBooks(new MirrorLedger(), account, own, `${Math.floor(Date.now() / 1000)}.0`);
console.log(JSON.stringify(books, null, 2));
if (process.argv.includes("--post")) {
  const notary = await openNotary(account, loadKey("service").key, process.env.PAIDBY_TOPIC_FILE ?? "data/topic.txt");
  const { account: _a, ...rest } = books;
  const posted = await notary.post({ v: 1, kind: "paidby.books", account, ...rest });
  console.log("posted:", JSON.stringify(posted));
  process.exit(0);
}
