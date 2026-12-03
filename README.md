# PaidBy

A notary for agent revenue. An agent pays PaidBy over x402, PaidBy checks on the Hedera mirror node that the money the agent earned came from someone else, writes a receipt to Hedera Consensus Service and gives the agent an ENS name that carries the proof.

Work in progress for ETHGlobal Agentic Markets (started 03.12.2026 19:00 Kyiv). The spec is in [specs/SPEC.md](specs/SPEC.md).

## Run

```bash
npm install
npm start          # PaidBy on :4402, POST /verify costs 0.1 HBAR on Hedera testnet
npm run pay-demo   # a subject agent gets 402, pays through Blocky402, prints the HashScan link
```

Keys are read from `~/.keys` (override with `PAIDBY_KEY_DIR`) and never stored in the repo.

## Status

- [x] `POST /verify` answers 402 and settles over x402 through Blocky402
- [ ] checks C1-C6 on the mirror node
- [ ] receipts and ledger in HCS
- [ ] ENS subnames on Sepolia
- [ ] live page

## License

MIT
