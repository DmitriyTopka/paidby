# Feedback for Hedera and ENS

Notes from building PaidBy over three days on Hedera testnet and Sepolia. Each point is something we hit, with what we did about it.

## Hedera

**Mirror node paging in time windows.** Listing an account's transactions by timestamp range returns empty pages with a `next` link, one per window of roughly 60 days, until it reaches the upper bound. A naive loop over `next` burns calls on empty pages. We pass the account's creation time as the lower bound and stop at a page cap (`src/ledger.ts`). A note in the REST docs, or a way to skip empty windows, would save others the same hour.

**HCS messages over 1024 bytes.** The SDK splits a long message into chunks and `execute` returns the first chunk's transaction. A reader that fetches one sequence number then gets a fragment that does not parse. We now keep every receipt in one chunk and refuse to write a longer one (`src/hcs.ts`). It would help if the mirror node `messages/{seq}` response said clearly that the message is chunk 1 of N.

**x402 settlement happens after the handler.** With `@x402/express` the payment settles only after our route returns a status below 400. Anything the route writes before that (for us, the HCS receipt) exists even if settlement then fails. We put the settlement transaction id in each receipt (`paidWith`) so anyone can check on the mirror node that it was paid. A hook that runs after settlement would make this cleaner.

**Blocky402 as a co-sender.** In settled x402 payments the facilitator account appears as a second sender because it pays the network fee. Any code that treats "every sender" as a payer has to account for it. We take the largest sender as the payer for PaidBy's books (`src/books.ts`).

**Testnet faucet and "who is a real customer".** Every testnet wallet starts from the same faucet, so the transfer graph alone cannot tell a real customer from a wallet made a minute ago. This is the main limit of PaidBy on testnet and the README lists what it does not catch, with the cost of each way around it.

**What worked well.** Topic creation with a submit key took one call, receipts show up on the mirror node within seconds, and HashScan links for topics, messages and transactions made every claim in our README checkable.

## ENS

PaidBy uses ENSv2 on Sepolia in two ways: `paidby.eth` carries PaidBy's own pointers (`hedera.account`, `hedera.topic`, `paidby.api`), and every agent that signed its check gets `<account number>.paidby.eth` with the verdict copied from its HCS receipt.

**v1 or v2 on Sepolia.** Before the start we checked that `paidby.eth` was free against the v1 registry, and it was. Only later did we read on the deployments page that the Sepolia v1 contracts are "no longer in use" and that names now live in the ENSv2 contracts. The check was right by luck. A line at the top of the v1 section saying "for new names on Sepolia use the v2 contracts below" would have saved us the doubt.

**Commit and register by hand.** We registered and wrote records with viem against the v2 ETHRegistrar, not through a library, so we rebuilt the commitment layout from the ensjs source (`makeL2Commitment`) and waited out `MIN_COMMITMENT_AGE` ourselves (`scripts/ens-setup.ts`). That was possible only because the ensjs source was there to read. A short "register a v2 name with plain contract calls" example in the docs would help teams that do not use ensjs.

**Subname roles.** Creating a subregistry for `paidby.eth` and handing out subnames meant picking a role bitmap. We took the roles from the ENSv2 tutorial (SET_SUBREGISTRY, SET_RESOLVER, their admins, CAN_TRANSFER_ADMIN) and kept ownership of every subname ourselves, because the records are PaidBy's statement about the agent, not the agent's own (`src/ens.ts`). A table of "which roles for which use" would make that choice faster.

**CCIP-Read on a server.** `POST /verify` accepts an ENS name from the client and reads its `hedera.account`. With CCIP-Read on, a name whose resolver points offchain would make our server fetch any URL that resolver names. We turned CCIP-Read off in the client (`sepoliaClient`), since our own names are fully onchain. It would be worth a sentence in the resolution docs: a backend that resolves names from untrusted input should think about this.

**A text record as service discovery.** This turned out to be the most useful part. Agents read the paid endpoint from the `paidby.api` record, so when we moved the server from a temporary tunnel to a VPS on 05.12 we changed one record and clients that read it followed. The same day, an agent registry that stores the endpoint inside the listing would not let us change it. We only write `paidby.api` after the new address answers `/health` as PaidBy's account.

**What worked well.** The Universal Resolver read custom text records with no setup, the Sepolia app shows them under "Other records" so a judge can check a subname without our code, and `npm run ens-check -- <name>` can compare a name with the HCS receipt it came from.
