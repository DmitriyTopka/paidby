# PaidBy

A notary for agent revenue. An agent pays PaidBy over x402, PaidBy checks on the Hedera mirror node that the money the agent earned came from someone else, writes a receipt to Hedera Consensus Service and gives the agent an ENS name that carries the verdict.

**Live page:** https://dmitriytopka.github.io/paidby/ (receipts, PaidBy's books, report check and ENS lookup, all read in the browser from public data).

**Paid endpoint:** read it from the `paidby.api` text record of [paidby.eth](https://sepolia.app.ens.domains/paidby.eth) on Sepolia. `PAIDBY_URL=ens npm run pay-demo -- <payment id>` does exactly that. PaidBy is also listed in the [HOL agent registry](https://hol.org/registry/agent/uaid:aid:3BMnAyZzukxsmh9zcDCAaimuH3JQvZSjsTGTjnAMD8yHRpLwCx8ds3r95mxM3naNXQ) as an x402 agent with this endpoint (`npm run hol-register`). The endpoint now lives at `https://paidby.2-27-41-223.sslip.io/verify`; the HOL entry still carries the older tunnel address (see Known limits). We change the ENS record only after a new address answers `/health` as PaidBy's account and topic.

Built during ETHGlobal Agentic Markets (from 03.12.2026 19:00 Kyiv). The spec is in [specs/SPEC.md](specs/SPEC.md).

## What works

- `POST /verify` is a paid endpoint (0.1 HBAR over x402, settled by Blocky402 on Hedera testnet). After payment it runs checks C1-C6 on the mirror node and returns a verdict, `verified`, `unverified` or `rejected`, with a reason for every check and HashScan links where a check found something to point at. One payment buys one verification; a reused payment gets `409` and is not charged. Send an `Idempotency-Key` header and a retry with the same key and body gets the stored answer (header `Idempotent-Replayed: true`) without being asked to pay again; the stored answer is kept only once the payment settled, and the same key with another body is simply a new check. Stored answers live in memory for a day, so after a server restart a retry is a new, paid check.
- **Receipts on HCS.** Every paid check writes one message to topic [0.0.11742531](https://hashscan.io/testnet/topic/0.0.11742531): subject, verdict, each check's result, the id of the payment that paid for it (`paidWith`) and the SHA-256 of the exact response the client got. Only PaidBy's key can write there. `pay-demo` reads the receipt back and checks the hash; the page does the same for a pasted report.
- **PaidBy's own books.** `GET /books` and `npm run books` compute income and costs from the ledger, not from our own notes: income from outside payers, income from our own accounts, HCS costs, other costs. `npm run books -- --post` writes a snapshot to the same topic. On 05.12 the books show 0.2 HBAR from two outside payers: agent 0.0.11727475 paid for a signed check of itself (receipt #13), and the Shopper retry tester paid for a check and reported PaidBy passed (receipt #14, entry #49 on its board). The rest of the receipts are self-tests of our demo agent, all `rejected`, as they should be. Per check the numbers are small: a receipt is one HCS message at about 0.007 HBAR (16 messages cost 0.117 HBAR by the evening of 05.12), so one outside check at 0.1 HBAR leaves about 0.09 HBAR. The books are still negative overall because creating the topic was a one-time 0.667 HBAR and our self-tests paid for their own receipts; the self-test income is counted separately and not as revenue.
- **ENS on Sepolia.** [paidby.eth](https://sepolia.app.ens.domains/paidby.eth) carries PaidBy's Hedera account and topic as text records. After each receipt the server publishes `<account>.paidby.eth` (for example [11553308.paidby.eth](https://sepolia.app.ens.domains/11553308.paidby.eth)) with the verdict, the receipt reference, the report hash and the time, all taken from the receipt on HCS. A client can also send its own ENS name with `/verify`: its `hedera.account` record must match the subject, or the request is refused before payment. `npm run ens-check -- <name>` reads a name and checks it against the receipt, with the topic and writer taken from paidby.eth.

| Check | Fails when |
|---|---|
| C1 payment exists | not successful, or no HBAR to the subject (not on the mirror node yet: unknown) |
| C2 payer is not the subject | the subject is one of the senders, or the money came only from system accounts |
| C3 payer not funded by the subject | value (HBAR or HTS tokens) from the subject reached a payer 1 or 2 hops back, or payer and subject share a public key |
| C4 no round trip | within 30 days after the payment, value from the subject reaches a payer, directly or through one account |
| C5 signed consent | the request is not signed by the subject's account key |
| C6 not our own accounts | the subject or a payer belongs to PaidBy |

Every sender of a payment is a payer and is checked. `verified` needs every check to pass for at least one payment and nothing to fail anywhere; one bad payment makes the whole claim `rejected`.

**A wallet from the faucet is not a customer.** Anyone can make one in a minute and pay themselves. A payer funded only by the faucet (or other system accounts) must have paid at least two other accounts 0.1 HBAR or more each, in transfers where it was the only sender, not the subject and not anyone the subject paid. Otherwise the answer is `unverified`.

**One wallet funding both sides is not a customer either.** If a wallet funded the payer (1 or 2 hops back) and also paid the subject directly, C3 is `unknown`. An investor can do that honestly, so it is not `rejected`, but it does not prove outside revenue. The same goes for a payer whose funders were themselves faucet wallets: then the payer or one of those funders must show the spending above.

**What the three answers mean.** Every answer carries a `meaning` field in plain words.

| Answer | Means | Does not mean |
|---|---|---|
| `rejected` | a check failed: a link to the subject, a payment or signature that is not valid, or one of PaidBy's own accounts; the failing check says which | |
| `verified` | no link to the subject found within 2 hops | proof of an outside customer: see the table below |
| `unverified` | not enough data to decide | an accusation |

**Fresh payments are provisional.** Money can still go back within 30 days, so a `verified` answer carries `provisionalUntil`. Run `/verify` again after that date for the final answer.

## A real rejection you can check

On 21.11, during our one pre-start test, our demo agent 0.0.11553308 funded account 0.0.11553311 ([HashScan](https://hashscan.io/testnet/transaction/1795253105.553477268)). On 03.12 that account paid the agent 0.01 HBAR ([HashScan](https://hashscan.io/testnet/transaction/1796328618.736791627)). Asked to verify that payment, PaidBy answers `rejected`:

- C3 fails: the payer was funded by the subject, 1 hop back.
- C4 fails: after the payment the subject sent money back to the payer. Here that money is the 0.1 HBAR fee for an earlier check, because 0.0.11553311 is PaidBy's own account.
- C6 fails: both accounts are ours.

Each failing check links the transaction it found. The fee for that check: [HashScan](https://hashscan.io/testnet/transaction/1796329592.230093688).

## Flow

1. The subject agent asks `POST /consent` for the exact text to sign, signs it with its account key, and sends `POST /verify` with its account, the payment ids, its project link and the signature.
2. Without a payment PaidBy answers `402 Payment Required` with the price in HBAR (x402 v2, `hedera:testnet`). The client signs the payment and sends the request again.
3. PaidBy checks the input. Bad input gets `400`, and because the answer is an error, x402 cancels the settlement: nothing is charged.
4. PaidBy runs C1-C6 on the mirror node and answers `200` with the verdict and its HCS receipt; Blocky402 settles the fee and pays the network fee. If the mirror node is down the answer is `502`, nothing is charged, and the same request can be retried.
5. In the background PaidBy publishes the verdict to `<account>.paidby.eth` on Sepolia.

## What PaidBy does not catch

On testnet almost every wallet is funded by the same faucet, so the transfer graph alone cannot prove that a customer is real. PaidBy makes faking cost more and leaves every step on the public ledger. These are the ways around it we know of, found by our own reviews, each with its rough cost. We stopped adding rules on 04.12: each new rule found a new way around it and started to hold back honest projects.

| Way around | What it takes |
|---|---|
| Two faucet wallets in a chain before the payer (faucet, G, F, payer) | 3 extra transfers |
| The payer pays two fresh team wallets 0.1 HBAR each first, to pass the spending rule | 2 transfers, 0.2 test HBAR |
| One team wallet 2 hops behind both sides (T to U to subject, T to F to payer) | 4 transfers |
| One team wallet that funds the subject through a middle wallet and the payer directly, and pays one more wallet | 4 transfers |
| A faucet wallet gets a real-looking amount in a transfer that also has another sender | 1 transfer with a co-sender |
| The subject gets more than 100 incoming transfers first, so its funders are not read | 100+ transfers |
| The payer's funder makes more than 100 payouts first, so its payment to the subject is not read | 100+ transfers |
| Launder through more than 2 hops, wait out the 30-day window, or settle off-chain | time or trust |

## Known limits

- Very active accounts (more than 100 transactions in the walked range, or more than 10 counterparties per hop) get `unknown` rather than a guess. A payer funded by an exchange wallet will usually land here.
- Only accounts with a single ECDSA or ED25519 key can sign the consent; others get `unknown` for C5.
- Testnet only, and Sepolia for ENS.
- The receipt is written just before x402 settles the fee. If settlement then fails, the receipt stays; its `paidWith` id shows on the mirror node whether the fee arrived, and the page marks it.
- The books read successful transactions only; fees of failed transactions are not counted.
- A consent signature has no nonce or expiry. Anyone who saw one can pay to run the same signed check again; the checks run fresh, so the answer is current, but the subject's ENS name then shows that older set of payments. A signed issued-at time is the fix we would add next.
- An Idempotency-Key replay is not bound to the payer: whoever sends the same key and the exact same body, the subject's signature included, gets the stored answer without paying. That answer is built from public ledger data and its receipt is already public on HCS, so the free copy reveals nothing new; binding replays to the payer is the fix if that changes.
- The paid endpoint runs as one process on a single small VPS (systemd, Caddy for HTTPS on an sslip.io name, a public health check every 5 minutes that restarts it after two misses). There is no second instance: the replay and idempotency stores are local to that process. The HOL registry entry still shows the earlier tunnel address, because our update of that entry was refused by HOL (`uaid_invariant_violation`, the field derived from the endpoint host is locked); paidby.eth always has the current one.

## Run it yourself

You need two funded Hedera testnet accounts with ECDSA keys (the [portal faucet](https://portal.hedera.com) gives test HBAR). Put each in a JSON file outside the repo:

```json
{ "evm": "0x<account EVM address>", "key": "<hex ECDSA private key>" }
```

By default PaidBy reads `~/.keys/paidby-service.json` (the account that gets paid) and the demo reads `~/.keys/paidby-demo-subject.json` (the agent that pays). Override with `PAIDBY_SERVICE_KEY_FILE` and `PAIDBY_SUBJECT_KEY_FILE`.

```bash
npm install
npm start                                   # PaidBy on :4402
npm run pay-demo -- 0.0.11553311@1796328613.325475764   # payments to your subject; prints the verdict
REPLAY_CHECK=1 npm run pay-demo -- <payment id>         # also resends the same payment, expects 409
IDEMPOTENCY_KEY=k1 npm run pay-demo -- <payment id>     # run twice: the second run gets the stored answer, pays nothing
npm run books                                           # PaidBy's books from the ledger (--post writes them to HCS)
npm run ens-check -- 11553308.paidby.eth                # ENS records against the HCS receipt
npm test                                                # offline tests for every check
```

`pay-demo` never pays more than 0.2 HBAR per call and exits non-zero if any step fails.

## Author's note

I'm Dmytro. I run testnet nodes and build bots for small shops. PaidBy started from a simple question: how do you know an agent's revenue is real and not money it sent to itself? AI wrote most of the code under my direction. I set the rules, checked the results and decided what to cut.

## History

The first commit (21:55 Kyiv, 03.12) holds the work from 21:46 to 21:55: about 140 lines of our code, the spec, and a generated `package-lock.json` that makes up most of its size. From then on each step is its own commit. The spec was written before the start; see [AI_USAGE.md](AI_USAGE.md).

## License

[MIT](LICENSE)
