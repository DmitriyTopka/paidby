# PaidBy

**Goal:** a notary for agent revenue. An agent pays PaidBy over x402, PaidBy checks on the Hedera mirror node that the money the agent earned came from someone else, writes a receipt to Hedera Consensus Service and gives the agent an ENS name that carries the proof.

Built during ETHGlobal Agentic Markets (from 03.12.2026 19:00 Kyiv). The spec is in [specs/SPEC.md](specs/SPEC.md).

## Works now / by 06.12

- **Now:** `POST /verify` is a paid endpoint. Without payment it answers `402`; a client pays 0.1 HBAR over x402, Blocky402 settles on Hedera testnet, the call returns `200`. The verdict is still `pending`.
- **By 06.12:** checks C1-C6 on the mirror node, receipts and PaidBy's own books in HCS, `name.paidby.eth` on Sepolia, a live page.

## Proof you can check without our code

- PaidBy's Hedera testnet account: [0.0.11553311](https://hashscan.io/testnet/account/0.0.11553311)
- A paid `/verify` call, 03.12.2026 21:58 Kyiv: [HashScan](https://hashscan.io/testnet/transaction/1796327901.507221063). Transfers: 0.0.11553308 pays 0.1 HBAR to 0.0.11553311; Blocky402's account 0.0.7162784 pays the network fee.
- Same on the mirror node: `https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.7162784-1796327893-167460070`

## Flow

1. The subject agent sends `POST /verify` with its account and the payment ids it wants checked.
2. PaidBy answers `402 Payment Required` with the price in HBAR (x402 v2, `hedera:testnet`).
3. The client signs the payment; Blocky402 settles it and pays the fee.
4. PaidBy answers `200`. Next step: run C1-C6 and write the receipt.

## Run it yourself

You need two funded Hedera testnet accounts with ECDSA keys (the [portal faucet](https://portal.hedera.com) gives test HBAR). Put each in a JSON file outside the repo:

```json
{ "evm": "0x<account EVM address>", "key": "<hex ECDSA private key>" }
```

By default PaidBy reads `~/.keys/paidby-service.json` (the account that gets paid) and the demo reads `~/.keys/paidby-demo-subject.json` (the agent that pays). Override with `PAIDBY_SERVICE_KEY_FILE` and `PAIDBY_SUBJECT_KEY_FILE`.

```bash
npm install
npm start                                   # PaidBy on :4402
npm run pay-demo -- 0.0.123@1796327334.101855094   # any payment id; prints 402, 200 and the HashScan link
```

`pay-demo` never pays more than 0.2 HBAR per call and exits non-zero if any step fails.

## History

The first commit (21:55 Kyiv, 03.12) holds the work from 21:46 to 21:55: about 140 lines of our code, the spec, and a generated `package-lock.json` that makes up most of its size. From then on each step is its own commit. The spec was written before the start; see [AI_USAGE.md](AI_USAGE.md).

## License

[MIT](LICENSE)
