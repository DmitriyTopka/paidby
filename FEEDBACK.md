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

See the ENS section of the README for the names and records. Feedback from wiring them up is added there as we finish it.
