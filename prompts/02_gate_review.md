# Review of step 2 (C1-C6)

Three reviewers ran in parallel, each given the code, the spec and the rules, not our conclusions. A council took the disputed design questions. An automated security review also ran on every commit.

**Code reviewer** found two ways to get `verified` for one's own money: a second, smaller sender in the payment was never checked, and a faucet-funded payer passed C3. Also: HTS token transfers were invisible, a fresh payment not yet indexed was `rejected` and charged, and "try again" after a mirror node error could not work.

**Rules checker** found the README promising more than the code (links for every check, input checked before the 402), the spec contradicting itself on the verdict rule and on faucet wallets, and placeholders left in the spec.

**Fresh-eyes judge** explained how they would cheat: a faucet wallet that pays you, three hops, paying back after 30 days or in a token, or a friend off-chain. And asked for an honest statement of what `verified` proves.

**Council, question 1 (faucet wallets):** options were unknown for every faucet-funded payer (kills the product on testnet), keep pass and call it a limit (kills the claim), or require independent spending. Verdict: a payer funded only by system accounts must have paid at least two other accounts 0.1 HBAR or more each, not the subject and not anyone the subject paid; plus fail C3 when payer and subject share a key.

**Council, question 2 (C4 window):** unknown until 30 days pass would mean no `verified` before the deadline. Verdict: pass, but mark the verdict provisional with a date, and do not promise revocation until it exists.

**Security review, on our own commits:** a re-encoded payment header passed the replay guard; unverified headers were stored; a failed write was ignored; one payment written two ways counted twice; a minor co-sender and a two-hop return passed; a fee payer could slip value in; no cap on mirror node calls; independent spending could use someone else's money or a cut-off history; NFTs were invisible.

**What changed:** all of the above is fixed with a test each, and each protection was checked by breaking it on purpose and watching a test fail. Accepted as a stated limit: fresh faucet wallets paying each other first, more than two hops, waiting out 30 days, off-chain deals.

**Live runs on testnet:** a self-funding case is `rejected` (C3, C4, C6 fail, with links); money straight from the faucet is `rejected` (C2); a reused payment gets `409`.
