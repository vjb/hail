# Proof

What backs up the README, and how to check it yourself. PayPal and Claude are stand-ins in every automated test, so those tests prove Hail's logic, not the services.

## Rules, checked by tests

| Claim | Where it is tested | Run |
|---|---|---|
| Only the listed status changes are possible, and the money is held in exactly the right ones | [`state.test.ts`](../src/domain/bounty/state.test.ts) | `npm run test:unit` |
| Without a hidden value or a trusted signature, a good photo goes to the owner | [`decision.test.ts`](../src/domain/verify/decision.test.ts) | `npm run test:unit` |
| Posts asking for codes, logins or reviews are blocked by the fixed rules | [`rules.test.ts`](../src/domain/screening/rules.test.ts) | `npm run test:unit` |
| Hail won't start with a PayPal setting other than sandbox | [`env.ts`](../src/lib/env.ts) (code, no test) | read it |
| A doubtful photo is not paid, and a passing one is paid once | [`verify.test.ts`](../src/domain/verify/verify.test.ts) | `npm test` |
| A failed or returned payout keeps the money held and can be sent again, once | [`payouts.test.ts`](../src/domain/payouts/payouts.test.ts) | `npm test` |
| 24 hours of owner silence pays the worker | [`timers.test.ts`](../src/domain/timers/timers.test.ts) | `npm test` |
| Three posts at the same moment can't pass a key's daily cap | [`service.test.ts`](../src/domain/bounty/service.test.ts) | `npm test` |
| The worker's quick photo check never sees the hidden value | [`verify.test.ts`](../src/domain/verify/verify.test.ts) | `npm test` |
| The example buyer voids the hold or refunds when something fails, and says so when it can't | [`purchase.test.ts`](../examples/requester-agent/test/purchase.test.ts) | `cd examples/requester-agent && npm test` |

`npm test` needs Postgres. CI runs all of these.

## Runs against the real Claude

[`qa/eval-history.csv`](../qa/eval-history.csv) is the raw log of every recorded run, all on 24 and 25 October 2026. It holds two kinds of row: `screen-…` rows follow the header, and `proof` rows have their own columns (time, kind, prompt version, cases, correct, percent correct, fakes paid automatically, cases waiting). [`qa/proof-eval-history.csv`](../qa/proof-eval-history.csv) is a one-row log from the first of those days. The rows don't record a commit, and the code has changed since: the camera rule above is newer than all of them.

- **Screening.** The last run got 87 of 87 labelled posts right and let none through that should have been stopped. The cases are in [`tests/screening/cases.ts`](../tests/screening/cases.ts). The prompt was improved against these same cases, so this is not a score for posts it has never seen.
- **Photos.** The last run got 10 of 10 right and paid no fakes. Two earlier runs did pay fakes, one and two of them; the second led to a rule change. Every picture in these runs was generated, altered or drawn.
- **Not done yet.** Cases R1 to R6 in [`tests/proof/cases.ts`](../tests/proof/cases.ts) need real phone photos and are marked `waiting` in every full run. Nothing here shows how often a real, honest photo passes.

To run them again: `npm run eval:screening` and `npm run eval:proof`. They need an Anthropic key and cost money.

## Real PayPal sandbox

`npm run payout:check` and `npm run e2e` drive the sandbox. No raw output from a sandbox run was kept, so there is nothing saved here to show for it. The example buyer has not been run against the real sandbox in its present form.

## Pictures

The three screens in the README were captured from a sandbox copy on 25 October 2026. Accounts, shops and items are invented. The owner's view was cropped to the task and the certificate to its page; nothing else was changed apart from size.
