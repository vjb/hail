# Lessons

**A convincing fake can pass every visual check.** A run of three generated photos, with the right code on "paper", paid two of them ([`qa/eval-history.csv`](qa/eval-history.csv), 25 October 2026, 14:40). Photos chosen from the phone have gone to the owner since [`e570d06`](https://github.com/vjb/hail/commit/e570d06), unless they carry a valid camera signature.

**That rule still trusted the wrong source.** The "taken in the camera" flag was sent by the worker's own browser, so anyone calling the API could set it. Reading the path from the upload to the payout showed it. Now the flag counts only next to a hidden value or a trusted signature ([`decision.ts`](src/domain/verify/decision.ts), [`decision.test.ts`](src/domain/verify/decision.test.ts)).

**Edited copies beat a fingerprint.** Turning, cropping or relabelling an earlier photo got past the image fingerprint. In [`da5583f`](https://github.com/vjb/hail/commit/da5583f) each submission began to be compared by the model with the worker's recent photos, and a comparison that can't run counts as doubt.

**"Failed" needs somewhere to go.** When PayPal refused or returned a payout, the payout row said so but the task stayed on "paying" for good, and the worker was told Hail was retrying when it wasn't. Failure is now a status of its own, with the money still held and a button to send it again ([`payouts.ts`](src/domain/payouts/payouts.ts), [`payouts.test.ts`](src/domain/payouts/payouts.test.ts)).

**A check made before a slow step is only a hint.** Three posts sent together all passed the daily cap, because each was checked before its screening finished. The cap is now checked again under a lock, at the moment the money is held ([`3545d70`](https://github.com/vjb/hail/commit/3545d70), with a test that sends three at once).

**The same kind of ID can behave differently in one company's API.** PayPal answers a repeated order request with the first result, but refuses a repeated payout batch with an error. Hail reads that error as "already sent" and looks the payout up, instead of failing or paying twice (`sendPayout` in [`payouts.ts`](src/domain/payouts/payouts.ts)).
