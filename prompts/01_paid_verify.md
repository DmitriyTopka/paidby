# Milestone 1: paid POST /verify

**Instruction from Dima (03.12.2026 21:47 Kyiv):** "Yes, start" on the plan below.

**Plan given to the assistant (from specs/SPEC.md, Milestones, 03.12 19:00-23:00):**
repo, spec and prompts in it; x402 `/verify` answers 402 and settles one payment on testnet.

**Constraints:**
- Hedera testnet only, x402 v2, Blocky402 facilitator, HBAR as the asset.
- Keys stay outside the repo and are never printed.
- No product code from before the start; the pre-start manual test script is not reused.

**Done means:** `POST /verify` without payment returns 402; a client pays 0.1 HBAR; the mirror node shows the transfer as SUCCESS; a HashScan link is printed.
