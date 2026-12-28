import type { VerifyOutput } from "@/ai/provider";
import type { ChecklistResult, ContentCredentials, ProofChecks } from "@/db/schema";

// The pay decision, with no database, network or model in it: only type imports, so plain Node can run
// it too (scripts/demo.mts). verify.ts gathers the facts, asks this file, and acts on the answer.
//
// Verification (verify-v2): AI checks the proof against the bounty's own checklist and runs proof
// checks on every photo. The outcome decides the worker's pay, and Hail pays for the truth, not for a
// yes: an item that honestly fails because of the item itself (cause "item") still counts as done.
//   fail      a confident failure caused by the proof (blurry, missing, wrong subject)
//   uncertain any doubt about the proof (code missing or wrong, screen, generated, mismatched photos,
//             incomplete checks), or any item not decided confidently → the owner decides
//   pass      every item decided confidently and no doubts → the worker is paid automatically
// Any AI problem also goes to the owner (never fails open, never fails the worker).

export const MIN_ITEM_CONFIDENCE = 0.7;

export type Outcome = "pass" | "fail" | "uncertain";

const CODE_DOUBT: Record<string, string> = {
  missing: "the photo code isn't visible",
  different: "a different photo code is visible",
  unreadable: "the photo code can't be read",
  not_requested: "the photo code isn't visible",
};

/** Plain reasons to doubt the proof; empty when the proof checks are clean. */
export function proofDoubts(proof: ProofChecks | null, photoCount: number, codeIssued: boolean[]): string[] {
  if (photoCount === 0) return [];
  if (!proof || proof.photos.length !== photoCount) return ["The proof checks didn't come back complete."];
  const out: string[] = [];
  proof.photos.forEach((p, i) => {
    const n = `Photo ${i + 1}`;
    // Every proof photo must answer a fresh code: the verifier can't reliably tell a generated photo
    // from a real one without it (proof eval G2), so a photo without one is never auto-accepted.
    if (!codeIssued[i]) out.push(`${n} was taken without a photo code.`);
    else if (p.code !== "matches") out.push(`${n}: ${CODE_DOUBT[p.code]}.`);
    if (p.screen) out.push(`${n} looks like a picture of a screen.`);
    if (p.generatedOrEdited) out.push(`${n} shows signs of being generated or edited.`);
  });
  if (proof.sameScene === false) out.push("The photos don't look like the same item or place.");
  out.push(...proof.concerns);
  return out;
}

/**
 * Content Credentials and capture path. Credentials add doubt when AI-made or broken. A photo picked as
 * a file (not taken in Hail's camera) is a doubt unless a valid, non-AI camera signature vouches for it:
 * the proof eval showed generated photos with the right code on "paper" pass the vision checks.
 *
 * "camera" is only what the worker's browser said, so on its own it proves nothing. It needs backing the
 * worker can't supply: a hidden value the photo had to match, or a signature from a trusted issuer (not
 * just a well-formed one, which anybody can make). Without either, the owner decides.
 */
export function credentialDoubts(creds: Array<ContentCredentials | null>, sources: Array<"camera" | "file" | null>, hasHiddenValue: boolean): string[] {
  return creds.flatMap((c, i) => {
    const n = `Photo ${i + 1}`;
    if (c?.aiGenerated) return [`${n}'s Content Credentials say it was made with AI.`];
    if (c && /invalid/i.test(c.validation)) return [`${n}'s Content Credentials don't check out: it may have been changed after it was signed.`];
    if (sources[i] === "file" && !c) return [`${n} was chosen from the phone rather than taken in Hail's camera.`];
    if (!hasHiddenValue && !/^trusted$/i.test(c?.validation ?? "")) return [`${n} can't be shown to come from a camera, and this task has no hidden value to check it against.`];
    return [];
  });
}

export function decide(items: ChecklistResult[], expected: string[], doubts: string[] = []): Outcome {
  if (items.length !== expected.length) return "uncertain";
  const confident = (x: ChecklistResult) => (x.confidence ?? 0) >= MIN_ITEM_CONFIDENCE;
  // A failure without a stated cause is treated as the proof's (the stricter reading).
  if (items.some((x) => x.passed === false && x.cause !== "item" && confident(x))) return "fail";
  if (doubts.length) return "uncertain";
  // The item didn't match: honest proof, but the owner confirms it's the right item and place before
  // anyone is paid, so a photo of any other object plus an alibi can't pay itself.
  if (items.some((x) => x.passed === false)) return "uncertain";
  if (items.every((x) => x.passed !== null && confident(x))) return "pass";
  return "uncertain";
}

/** Turns the verifier's answer into the decision: item results, proof checks, outcome and rationale. */
export function interpret(
  value: VerifyOutput,
  checklist: string[],
  photos: Array<{ code: string | null; source: "camera" | "file" | null; credentials?: ContentCredentials | null }>,
  accountDoubts: string[],
  hasHiddenValue: boolean,
) {
  // Align the model's answers to the bounty's checklist by position; text must match the item.
  const items: ChecklistResult[] = checklist.map((item, i) => {
    const x = value.checklist[i];
    return x
      ? { item, passed: x.passed, reason: x.reason, confidence: x.confidence, cause: x.passed === false ? (x.cause ?? "proof") : null }
      : { item, passed: null, reason: "Not assessed.", confidence: 0 };
  });
  const proofChecks: ProofChecks | null = value.photos
    ? {
        photos: value.photos
          .slice(0, photos.length)
          .map((p, i) => ({ code: p.code, screen: p.screen, generatedOrEdited: p.generated_or_edited, source: photos[i]?.source ?? null, credentials: photos[i]?.credentials ?? null })),
        sameScene: value.same_scene ?? null,
        concerns: (value.concerns ?? []).slice(0, 5),
      }
    : null;
  const itemDoubts = items.some((x) => x.passed === false && x.cause === "item") ? ["The item didn't match the listing. Check the photos show the right item and place before the worker is paid."] : [];
  const doubts = [...proofDoubts(proofChecks, photos.length, photos.map((p) => !!p.code)), ...credentialDoubts(photos.map((p) => p.credentials ?? null), photos.map((p) => p.source), hasHiddenValue), ...accountDoubts, ...itemDoubts];
  const result = decide(items, checklist, doubts);
  const rationale = result === "uncertain" && doubts.length ? `${value.summary} Sent to the owner because: ${doubts.join(" ")}` : value.summary;
  return { items, proofChecks, result, rationale, doubts };
}
