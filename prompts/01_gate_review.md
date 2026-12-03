# Review of milestone 1

**Instruction from Dima (03.12.2026, during the push of milestone 1):** after every finished step, check and test it through independent reviewers and a council before moving on.

Three reviewers ran in parallel, each given the code and the rules, not our conclusions:

1. **Code reviewer:** x402 flow, key safety, demo client. Found: no charge on a 400 (settlement is cancelled when the handler fails, `@x402/express` 2.33.0); replay of one payment signature would rerun side effects once checks write to HCS and ENS; the demo did not fail on errors; the spend cap followed the server price; a broken key file could leak key text in a parse error.
2. **Rules checker:** commit window, public repo, licence, AI disclosure, milestone scope. Found: one large first commit; no LICENSE file; prompts missing; "tests" claimed but none exist; a pre-start transaction id in the demo.
3. **Fresh-eyes judge:** README only. Found: no proof link, no way to run it without guessing the key format, internal notes left in the spec.

**Council question:** what to do about the single first commit. Options: keep history and commit small from now on; rewrite history with force push; recreate the repo. Verdict: keep history. A rewrite would conflict with the repo creation time GitHub already records and would look like the forgery the rule is about.

**Changes made after review:** LICENSE file; key files with neutral names, documented format and safe errors; demo takes payment ids as arguments, caps spend at 0.2 HBAR and fails loudly; README with proof links, run instructions and history; generated lock file marked; spec cleaned of internal notes; this folder.

**Re-check:** a fourth reviewer, given only the repo, confirmed each fix against the code and the mirror node and passed the gate. It also noted that the six fix commits landed within about two minutes, because they were made one after another right after the review.

**Carried into the next step:** replay protection before C1-C6 add side effects; `signature` and `project` from the spec are not checked yet.
