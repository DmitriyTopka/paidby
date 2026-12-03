# PaidBy

**Goal:** a notary for agent revenue. An agent pays PaidBy over x402, PaidBy checks on the Hedera mirror node that the money the agent earned came from someone else, writes a receipt to Hedera Consensus Service and gives the agent an ENS name that carries the proof.

Built during ETHGlobal Agentic Markets (from 03.12.2026 19:00 Kyiv). The spec is in [specs/SPEC.md](specs/SPEC.md).

## Works now / by 06.12

- **Now:** `POST /verify` is a paid endpoint (0.1 HBAR over x402, settled by Blocky402 on Hedera testnet). After payment it runs checks C1-C6 on the mirror node and returns a verdict: `verified`, `unverified` or `rejected`, with a reason and HashScan links for every check. One payment buys one verification; a reused payment gets `409` and is not charged.
- **By 06.12:** receipts and PaidBy's own books in HCS, `name.paidby.eth` on Sepolia, a live page.

| Check | Fails when |
|---|---|
| C1 payment exists | not found, not successful, or no HBAR to the subject |
| C2 payer is not the subject | the only sender is the subject, or there is no outside sender |
| C3 payer not funded by the subject | the subject sent money into the payer's funding, 1 or 2 hops back |
| C4 no round trip | after the payment, money from the subject reaches the payer, directly or through one account, within 30 days |
| C5 signed consent | the request is not signed by the subject's account key |
| C6 not our own accounts | the payer or the subject belongs to PaidBy |

Faucet and other system accounts (0.0.1-0.0.1000) are neutral. A history too long to walk gives `unknown`, never `pass`.

## Proof you can check without our code

- PaidBy's Hedera testnet account: [0.0.11553311](https://hashscan.io/testnet/account/0.0.11553311)
- A paid `/verify` call, 03.12.2026 21:58 Kyiv: [HashScan](https://hashscan.io/testnet/transaction/1796327901.507221063). Transfers: 0.0.11553308 pays 0.1 HBAR to 0.0.11553311; Blocky402's account 0.0.7162784 pays the network fee.
- Same on the mirror node: `https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.7162784-1796327893-167460070`

## A real rejection you can check

On 21.11 our demo agent 0.0.11553308 funded account 0.0.11553311 ([HashScan](https://hashscan.io/testnet/transaction/1795253105.553477268)). On 03.12 that account paid the agent 0.01 HBAR ([HashScan](https://hashscan.io/testnet/transaction/1796328618.736791627)). Asked to verify that payment, PaidBy answers `rejected`: C3 fails (the payer was funded by the subject, 1 hop) and C6 fails (both accounts are ours). The fee for that check: [HashScan](https://hashscan.io/testnet/transaction/1796328696.670644997).

## Flow

1. The subject agent signs a consent text (`POST /consent` shows it) and sends `POST /verify` with its account, the payment ids, its project link and the signature.
2. PaidBy checks the input first; bad input gets `400` and costs nothing.
3. PaidBy answers `402 Payment Required` with the price in HBAR (x402 v2, `hedera:testnet`). The client signs the payment; Blocky402 settles it and pays the network fee.
4. PaidBy runs C1-C6 on the mirror node and answers `200` with the verdict.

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
npm test                                                # offline tests for every check
```

`pay-demo` never pays more than 0.2 HBAR per call and exits non-zero if any step fails.

## History

The first commit (21:55 Kyiv, 03.12) holds the work from 21:46 to 21:55: about 140 lines of our code, the spec, and a generated `package-lock.json` that makes up most of its size. From then on each step is its own commit. The spec was written before the start; see [AI_USAGE.md](AI_USAGE.md).

## License

[MIT](LICENSE)
