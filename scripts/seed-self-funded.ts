// Builds a known-bad case on testnet for the demo: the service account (which the demo subject funded
// on 21.11) pays the demo subject 0.01 HBAR. Verifying that payment must fail C3 (the payer was funded
// by the subject) and C6 (both accounts are ours). Prints the payment id to pass to pay-demo.
import { AccountId, Client, Hbar, PrivateKey, TransferTransaction } from "@hiero-ledger/sdk";
import { loadKey } from "../src/config.js";
import { accountIdByEvm } from "../src/mirror.js";

const service = loadKey("service");
const from = await accountIdByEvm(service.evm);
const to = await accountIdByEvm(loadKey("demo-subject").evm);
const client = Client.forTestnet().setOperator(AccountId.fromString(from), PrivateKey.fromStringECDSA(service.key));
const tx = await new TransferTransaction()
  .addHbarTransfer(from, Hbar.fromTinybars(-1_000_000))
  .addHbarTransfer(to, Hbar.fromTinybars(1_000_000))
  .execute(client);
const receipt = await tx.getReceipt(client);
console.log(`${receipt.status} payment ${tx.transactionId.toString()} from ${from} to ${to}`);
client.close();
