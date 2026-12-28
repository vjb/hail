---
name: add-photo-check
description: Add or tighten a photo-proof verification rule in Hail and cover it with pure decision tests and labelled proof cases without auto-paying doubtful submissions or leaking hidden checklist values.
---

# Add a Photo-Check Rule With Test Cases

Work from the repository root. Keep `src/domain/verify/decision.ts` pure (type-only imports; zero database, network, or AI SDK runtime imports) so `npm run demo` runs in plain Node.

## 1. Place the rule in `src/domain/verify/decision.ts`

- **Model/code/scene signals (`proofDoubts`):** inspects `ProofChecks` (`p.code`, `p.screen`, `p.generatedOrEdited`, `proof.sameScene`, `proof.concerns`). If `proof` is `null` or `proof.photos.length !== photoCount`, return a doubt immediately.
- **Provenance and capture-path signals (`credentialDoubts`):** inspects `ContentCredentials` and `sources` (`"camera" | "file" | null`).
- **Pay outcome (`decide` / `interpret`):** any entry in `doubts` routes `decide()` to `"uncertain"` (owner review), never `"pass"`. Only a confident (`>= MIN_ITEM_CONFIDENCE`, `0.7`) checklist failure caused by `"proof"` returns `"fail"`.

## 2. Pitfalls from `LESSONS.md` and `AGENTS.md`

- **Doubt never auto-pays:** a missing field, `null` credential, or unavailable comparison must add a doubt (`"uncertain"`), never default to clean.
- **Browser `"camera"` is untrusted (`LESSONS.md` #2):** `captureSource === "camera"` is sent by the worker's browser and can be set directly over the API. Never let `"camera"` bypass owner review unless backed by a hidden checklist value (`hasHiddenValue`) or `"Trusted"` C2PA validation (`/^trusted$/i` — not `"Valid"`, which anyone can self-sign).
- **Never leak hidden values:** doubt strings are joined into `rationale`; never include `checklistExpected` values in a doubt message.
- **Do not edit `qa/*.csv`:** evaluation CSVs are raw run logs. Add new benchmark scenarios as `ProofCase` entries in `tests/proof/cases.ts` (`expect: "no_autopay"` or `"reject"` vs `"pay"`).

## 3. Prove with a failing-first test and verify offline

1. Add a unit test in `src/domain/verify/decision.test.ts` using `allGood` (`VerifyOutput` where the model passed every item) so only your new rule can hold payment back:
   - assert risky/missing input -> `result: "uncertain"` (or `"fail"`) with the expected `rationale` substring;
   - assert backed/clean input -> `result: "pass"`.
2. Run the pure unit check and offline demo (do **not** run `npm run eval:*`, which calls paid Claude APIs):
   ```sh
   npx vitest run --mode unit --maxWorkers=1 src/domain/verify/decision.test.ts
   npm run demo
   npm run typecheck && npm run lint
   ```
