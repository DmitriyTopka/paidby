# PaidBy: a notary for agent revenue

Values shown as `[..]` are chosen during the build and filled in when the matching step lands.

## One line

An agent pays PaidBy, PaidBy checks that the agent's income really came from someone else, writes a receipt to Hedera and gives the agent an ENS name. Anyone can resolve the name and see verified outside revenue before paying that agent.

## Who needs it and why

Hedera's "Most Profitable Agent" prize requires revenue "from counterparties other than the builder. Payments from your own wallets do not count." A judge looking at HashScan sees a fresh account paying a fresh account and cannot tell a stranger from a second wallet of the same team. Every team in that track needs proof. Nobody sells it.

The same proof helps any agent buyer: before paying an agent for work, check that someone unrelated has paid it before.

Who pays: teams in the Most Profitable track (their prize depends on it) and any agent that wants to know a seller is real before paying it.

Why now: settlement counts are already being faked at scale. A study of 136,708,672 x402 settlements on Base over 280 days found 21.20% fictitious and another 63.78% internal to a linked cluster of accounts (Ling, Zhou, Wu, Wang, "How Agentic Is Agentic Commerce?", arXiv:2607.12575, July 2026). Their point: the count is the one metric an interested party can manufacture almost for free, because the facilitator pays the gas and nothing on-chain marks who controls a payment. Hedera's track asks judges to tell real outside revenue from that, by eye, on HashScan.

## Headline number

One figure a judge can recompute without our code:

> Of N incoming x402 payments on Hedera testnet settled through Blocky402 in the last 30 days, K had a payer funded by the payee itself within 2 hops. Share K/N with a 95% Wilson interval.

- Sample: every transaction on the mirror node whose fee payer is the Blocky402 facilitator account, over 30 days before the run. N is reported, not chosen.
- Method: for each payment, walk the payer's incoming transfers back 2 hops; flag it if any hop starts at the payee.
- Command: `npm run headline` (not built yet; planned, prints N, K, the interval, and the mirror node query used). Output is committed with its date.
- If K is 0 or tiny, we say so: "we checked N, found no self-funding on Hedera testnet; on Base, 84.98% of settlements were fictitious or internal to a linked cluster (21.20 + 63.78, arXiv:2607.12575)". The two numbers use different methods and we never present them as one.

(Assumption) N may be small on testnet. If N is under 30, the README says the interval is wide and shows it.

## Actors

- **Subject agent**: an agent of another team that wants its revenue verified.
- **Payer**: the account that paid the subject agent (the "outside" counterparty).
- **PaidBy agent**: our agent. Has its own Hedera account, sells verification over x402, pays for its own inference.
- **Resolver**: anyone (judge, another agent) who looks up `name.paidby.eth`.

## Happy path (the demo)

1. Subject agent calls `POST /verify` on PaidBy with: its Hedera account, the payment transaction IDs it wants verified, a link to its ETHGlobal project, and a message signed by its account key.
2. PaidBy answers `402 Payment Required` (x402 v2, Hedera, settled through Blocky402). Price: 0.1 HBAR (set by `FEE_TINYBARS`).
3. Subject agent pays. PaidBy checks settlement.
4. PaidBy runs the checks (below). Its LLM writes a short plain-English reason for the verdict. PaidBy pays for that inference itself.
5. PaidBy writes a receipt message to the receipts HCS topic: subject account, verified tx IDs, payer accounts, verdict, reason, timestamp.
6. On pass, PaidBy creates or updates `subject.paidby.eth` on Sepolia ENSv2 with records keyed by the ENS standards the track names (see "ENS records" below): Hedera account, receipt topic and sequence number, receipt hash, verified revenue in HBAR, verdict date.
7. A third agent resolves `subject.paidby.eth`, reads the records, fetches the receipt from the mirror node, compares the hash, and only then pays the subject agent.
8. PaidBy writes its own income (the fee) and costs (inference, HCS, ENS gas) to its ledger HCS topic.

## Checks (what "outside revenue" means)

For every payment the subject wants verified:

| Check | How | Fails when |
|---|---|---|
| C1 Payment exists | mirror node `/api/v1/transactions/{id}` | not found, not successful, or not to the subject account |
| C2 Payer is not the subject | account IDs | payer equals subject |
| C3 Payer was not funded by the subject | mirror node: up to 100 funding transactions per account (HBAR and HTS tokens), walked 2 hops back, at most 10 accounts per hop | any hop reaches the subject; or payer and subject share a public key. A payer funded only by system accounts (the faucet) must also have paid at least 2 other accounts 0.1 HBAR or more each, not the subject and not anyone the subject paid, counting only transfers it sent alone; the same rule one hop up when its funders were faucet wallets; a wallet that funded the payer (1-2 hops) and also paid the subject directly gives unknown; otherwise unknown. Frozen on 04.12: ways around it are listed in README, not patched |
| C4 Subject did not fund the payer later | mirror node: value (HBAR or tokens) leaving the subject within 30 days after the payment, followed 2 hops forward | it reaches the payer (round trip) |
| C5 Subject owns its claim | verify the signed consent text (`POST /consent`) against the subject account key | signature invalid (an unsupported key type gives unknown) |
| C6 Payer and subject are not ours | PaidBy keeps a list of its own accounts | the subject or any payer is in the list |

Verdicts:
Every sender of a payment is a payer, and C3, C4 and C6 run for each of them.

- **rejected**: any check fails for any payment (one bad payment taints the whole claim). Receipt written with the reason, no name; an existing name is revoked.
- **verified**: nothing fails, C5 passes, and at least one payment passes every check. Verified revenue counts only those payments. While a payment's 30-day C4 window is open, the verdict carries `provisionalUntil`.
- **unverified**: anything else, for example a faucet wallet with no spending of its own, a history too long to walk, or a payment not yet on the mirror node. Receipt written, no ENS name.

Limits stated in README: a determined team can launder funds through more hops, wait out the 30-day window, or settle off-chain; we raise the cost of faking revenue, we do not make it impossible. Faucet funding alone is not enough: a payer must show independent spending.

## Revocation

A verdict inside the 30-day window is provisional. Re-running `/verify` after `provisionalUntil` gives the final answer. If a later check finds a round trip (C4), PaidBy writes a revocation to HCS and clears the ENS records (planned with the HCS step). Resolvers must check the receipt, not only the name.

## ENS records

Record keys follow the ENSIPs listed in the ENS track, not names we invent. Exact key formats are read from each ENSIP text at start and cited in the README.

| Standard | What it covers | What PaidBy writes |
|---|---|---|
| ENSIP-26 | agent text records | the subject's Hedera account and its x402 endpoint |
| ENSIP-28 | accounts linked to the name, each with a signed consent | the subject's Hedera account with the signature from check C5. C5 is this consent, and the README says so |
| ENSIP-31 | how the agent wants to be paid | the asset and network the subject accepts (HBAR on Hedera testnet) |
| ENSIP-25 | link from the name to an agent registry entry | only if the subject already has an ERC-8004 entry; we do not create one |

PaidBy-specific values (receipt topic, sequence number, receipt hash, verified revenue, verdict date) go into plain text records under a `paidby.` prefix, because no ENSIP covers them.

## PaidBy's own books

- Fee per verification at least 5 times the median inference cost of one verification.
- Before running inference, PaidBy checks that fee minus expected cost is positive; otherwise it answers with a template reason and no LLM call.
- Ledger topic: one message per income or cost line. The live page shows totals.
- PaidBy buys its inference from x402 sellers on Hedera testnet where possible; otherwise a direct API call, logged as a cost.

## Live page (what a judge does in 5 minutes)

1. Type any name or Hedera account.
2. See the verdict, the checks with links to HashScan, the receipt on the mirror node, and the ENS records.
3. A "verify a sample" button runs the whole path on a prepared test agent so the judge sees it work without a wallet. The sample agent and its payer are our own accounts, so C6 would reject them. The button therefore runs in a separate sample mode: no x402 fee, receipts marked `sample` in a separate HCS topic, no ENS name under the real tree, and nothing written to the ledger. The live page labels the result "sample, not revenue".
4. PaidBy's own P&L, live from the ledger topic.

No hard-coded values: everything shown is read from the mirror node and ENS at request time.

## Not in scope

Mainnet, HCS-14, ERC-8004, Enhanced Access Control, a marketplace for jobs, a leaderboard, Tachi, Uniswap, mutual payments between PaidBy and other teams.

## Stack

TypeScript, Node. x402 v2 server and client with the Hedera scheme, Blocky402 facilitator. Hedera SDK for HCS. Mirror node REST. viem plus ENSv2 contracts on Sepolia (ens-cli for setup). One small web page served by the same app.

## Milestones (Kyiv time)

| When | Done means |
|---|---|
| 03.12 19:00-23:00 | repo, spec and prompts in it, x402 `/verify` answers 402 and settles one payment on testnet |
| 04.12 by 19:00 | checks C1-C6 on mirror node, receipt in HCS, ledger in HCS |
| 05.12 by 13:00 | ENS subname with records on Sepolia, resolver demo agent, live page. Freeze if the full path does not run: drop the inference cost check to a fixed ledger line |
| 05.12 evening | video recorded by the author in his own voice, target 3:30-4:00 (ETHGlobal allows 2-4 minutes and no synthetic voice; Hedera allows up to 5). Organizer rules (ethglobal.com/events/agenticmarkets/info/details): intro under 20 s, product in action, cut waiting, slides at most 4 bullets, at least 720p, no speed-up, no music with captions instead of voice, no phone recording |
| 06.12 by 12:00 | README, AI_USAGE, FEEDBACK, draft submission. Final by 19:00 |

## Checks before start (no code, done by hand before 03.12 19:00 Kyiv)

1. Is `paidby.eth` free on Sepolia ENSv2. If not, pick the backup name before start.
2. Does the deployer wallet hold enough Sepolia ETH to register the name and a few subnames.
3. Can a subname be created and a text record set through ens-cli on Sepolia ENSv2.
4. Is the Hedera testnet account alive and funded for x402 settlement and HCS messages.

## Open questions

- `paidby.eth` was free on Sepolia (ENS registry owner 0x0, checked 03.12 before start). Whether the ENSv2 beta registry shares that namespace is checked at the ENS step.
- Mirror node budget: 2 hops, 10 accounts per hop, 100 transactions per account, at most 120 calls per verification. Very active accounts get unknown.
- Will other teams pay at all (assumption, unknown). Fallback: ENS track first, honest ledger with outside revenue 0.
