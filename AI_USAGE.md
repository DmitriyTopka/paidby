# How AI was used

PaidBy is a one-person entry. Dima (Dmytro Topka) works with an AI coding assistant, Claude Code. This file says plainly which parts the AI wrote and which decisions were Dima's, file by file.

## Who did what

**The AI assistant wrote:** all of the code and tests, the spec text, the README and the other docs, and the commit messages. Every commit it made carries a `Co-Authored-By: Claude` line (34 of the 35 commits up to 1eb515b). Commits go out under Dima's GitHub account because the repository is his.

**Independent AI reviewers** (separate Claude sessions that do not see the builder's reasoning) checked every step before the next one started. A council of five AI reviewers settled the one disputed design question (C3, frozen on 04.12). Their findings and what changed after them are in [prompts/](prompts/).

**Dima decided:**
- to enter this event and these two tracks, and to build PaidBy out of the ideas the assistant put in front of him;
- the working rule for the whole build: every finished step is checked by reviewers before the next one starts;
- go or stop at each milestone, including the public repository;
- on 05.12, to build the full scope (ENS and a live page included) instead of a cut-down plan;
- the author's note in the README, committed by him in the GitHub web editor (a3d63e4; the wording was drafted with the assistant and checked by him);
- the demo video: he records and narrates it himself.

## File by file

| File or folder | Written by | Human part |
|---|---|---|
| `src/checks.ts` (checks C1-C6, verdict rule) | AI | go to build the checks; C3 frozen by the AI council |
| `src/ledger.ts`, `src/mirror.ts` (mirror node reads) | AI | none |
| `src/replay.ts` (one payment buys one check) | AI | none |
| `src/server.ts` (x402 paid endpoint, `/books`) | AI | none |
| `src/hcs.ts`, `src/books.ts` (HCS receipts, PaidBy's books) | AI | none |
| `src/ens.ts`, `scripts/ens-*.ts` (ENS names on Sepolia) | AI | none |
| `scripts/pay-demo.ts`, `scripts/books.ts`, `scripts/seed-self-funded.ts` | AI | none |
| `src/idempotency.ts` (no second charge on a retry) | AI | approved asking Shopper to test it |
| `scripts/hol-register.ts` (HOL registry listing) | AI | approved the listing |
| server move to a VPS (systemd, Caddy, health check) | AI | approved the move |
| `test/` | AI | none |
| `site/` (the live page) | AI | none |
| `specs/SPEC.md` | AI | approved before the start |
| `README.md` | AI | author's note (see above) |
| `prompts/` | AI | the rule that every step is reviewed |
| `LICENSE` | MIT template | none |

## Before the start

The spec in [specs/](specs/) was written before the start (03.12.2026 19:00 Kyiv), and one manual test payment was made with a throwaway script outside this repo. The accounts from that test (0.0.11553308 and 0.0.11553311) are reused here as our demo agent and PaidBy's account; their 21.11 transfers appear in the README as a real self-funding case. No product code was written before the start, and that script is not reused here.
