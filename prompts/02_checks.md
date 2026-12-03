# Step 2: checks C1-C6

**Instruction from Dima (03.12.2026, evening):** "Yes, start C1-C6", with his standing rule that every finished step goes through independent reviewers and a council before the next one.

**Plan given to the assistant (specs/SPEC.md, Checks and Verdicts):** run C1-C6 on the mirror node after the fee is paid, return the verdict with reasons, and protect against one payment being used twice.

**Rehearsal before coding** (concrete questions, live mirror node):
1. Listing an account's history from far in the past returns an empty first page; start from the account's creation time.
2. The testnet faucet pays from 0.0.2, a system account.
3. Our own accounts already form a real self-funding case (the demo agent funded PaidBy's account on 21.11), so C3 can be shown failing on live data.
4. The testnet mirror pages through time in ~60-day windows with empty pages until the upper bound; a far-future bound loops for thousands of pages. Fixed with a real bound and a page cap.

**Done means:** offline tests for every check, each mutation-checked; a live paid run that shows a real rejection with links; a reused payment refused.
