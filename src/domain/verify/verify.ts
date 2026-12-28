import { and, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { ai } from "@/ai";
import type { DB } from "@/db/client";
import { bounties, photos, proofChallenges, submissions, users, verifications, type ChecklistResult, type ProofChecks } from "@/db/schema";
import { transition } from "@/domain/bounty/state";
import { checkLocation, distanceMeters, placeOf } from "@/lib/geo";
import { SAME_PHOTO_MAX_BITS } from "@/lib/phash";
import { startPayout } from "@/domain/payouts/payouts";
import { interpret, type Outcome } from "./decision";

// Loads a submission, asks the model about it, adds the doubts Hail can see for itself, and applies the
// decision (decision.ts) to the task and its money.

type SubmissionRow = typeof submissions.$inferSelect;
type BountyRow = typeof bounties.$inferSelect;
type PhotoRow = typeof photos.$inferSelect;

/**
 * Doubts outside the main verdict: a photo that matches one sent for another task (by
 * fingerprint, or by the model comparing it with the worker's latest photos), a photo flagged as
 * unusable when it was taken, and a location inside the task area only thanks to the phone's own
 * accuracy estimate.
 */
export async function submissionDoubts(database: DB, s: SubmissionRow, b: BountyRow, ordered: PhotoRow[]) {
  const doubts: string[] = [];
  const flagged = new Set<number>();
  const chIds = ordered.map((p) => p.challengeId).filter((x): x is string => !!x);
  const issued = chIds.length ? await database.select({ id: proofChallenges.id, issuedAt: proofChallenges.issuedAt }).from(proofChallenges).where(inArray(proofChallenges.id, chIds)) : [];
  for (const [i, p] of ordered.entries()) {
    // Writing a code on paper and taking the photo takes a person longer than this; a script doesn't.
    const ch = issued.find((c) => c.id === p.challengeId);
    if (ch && p.createdAt.getTime() - ch.issuedAt.getTime() < MIN_HUMAN_CAPTURE_MS)
      doubts.push(`Photo ${i + 1} arrived ${Math.max(0, Math.round((p.createdAt.getTime() - ch.issuedAt.getTime()) / 1000))} s after its code appeared, faster than a person can write the code and take the photo.`);
    if (p.check && p.check.usable === false) doubts.push(`Photo ${i + 1} was flagged when it was taken${p.check.problems.length ? `: ${p.check.problems.join(" ")}` : "."}`);
    if (p.dhash === null || p.dhash === undefined) continue;
    const same = await database
      .select({ id: photos.id })
      .from(photos)
      .where(
        and(
          isNotNull(photos.dhash),
          isNotNull(photos.claimId),
          ne(photos.claimId, s.claimId),
          sql`length(replace(((${photos.dhash} # ${p.dhash.toString()}::bigint)::bit(64))::text, '0', '')) <= ${SAME_PHOTO_MAX_BITS}`,
        ),
      )
      .limit(1);
    if (same.length) {
      flagged.add(i);
      doubts.push(`Photo ${i + 1} looks the same as a photo sent for another task.`);
    }
  }
  // Turned, cropped or relabeled copies slip past the fingerprint (proof-fraud round 2), so the model
  // compares these photos with the worker's own latest photos for other tasks.
  const earlier = await database
    .select({ bytes: photos.bytes })
    .from(photos)
    .where(and(eq(photos.ownerUserId, s.workerId), isNotNull(photos.claimId), ne(photos.claimId, s.claimId)))
    .orderBy(desc(photos.createdAt))
    .limit(EARLIER_PHOTOS_COMPARED);
  if (earlier.length && ordered.length) {
    const r = await ai().comparePhotos({ photos: ordered.map((p) => p.bytes.toString("base64")), earlier: earlier.map((e) => e.bytes.toString("base64")) }, { bountyId: b.id, submissionId: s.id });
    if (!r.ok) doubts.push("Hail couldn't check whether these photos were reused from the worker's other tasks.");
    else
      for (const i of [...new Set(r.value.matches.map((m) => m.photo - 1))].filter((i) => i >= 0 && i < ordered.length && !flagged.has(i)).sort((x, y) => x - y))
        doubts.push(`Photo ${i + 1} looks made from a photo this worker sent for another task (turned, cropped or edited).`);
  }
  const loc = checkLocation(b.location, s.location);
  if (loc.required && loc.shared && loc.ok && loc.distanceM > loc.radiusM)
    doubts.push(`The phone placed the worker ${loc.distanceM} m away, inside the ${loc.radiusM} m area only after allowing for poor location accuracy.`);
  return doubts;
}

/** How many of the worker's latest photos for other tasks the reuse check compares against. */
export const EARLIER_PHOTOS_COMPARED = 6;

/** Less time than this between a photo code appearing and the photo arriving is a doubt. */
export const MIN_HUMAN_CAPTURE_MS = 8_000;

/** Verifies a submission whose bounty is `verifying`. Idempotent: does nothing if already decided. */
export async function verifySubmission(database: DB, submissionId: string) {
  const [s] = await database.select().from(submissions).where(eq(submissions.id, submissionId));
  if (!s) return null;
  const [b] = await database.select().from(bounties).where(eq(bounties.id, s.bountyId));
  if (!b || b.status !== "verifying") return null;
  const prior = await database.select({ id: verifications.id }).from(verifications).where(eq(verifications.submissionId, submissionId)).limit(1);
  if (prior.length) return null;

  const rows = s.photoIds.length ? await database.select().from(photos).where(inArray(photos.id, s.photoIds)) : [];
  const ordered = s.photoIds.map((id) => rows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => !!r);
  const challengeIds = ordered.map((p) => p.challengeId).filter((x): x is string => !!x);
  const challenges = challengeIds.length ? await database.select().from(proofChallenges).where(inArray(proofChallenges.id, challengeIds)) : [];
  const codeFor = (p: (typeof ordered)[number]) => challenges.find((c) => c.id === p.challengeId)?.code ?? null;
  const r = await ai().verifyProof(
    {
      bounty: { title: b.title, instructions: b.instructions, acceptanceChecklist: b.acceptanceChecklist, checklistExpected: b.checklistExpected ?? null, product: b.product ?? null },
      photos: ordered.map((p) => ({ label: b.deliverables[p.slot ?? 0]?.description ?? "Proof photo", base64: p.bytes.toString("base64"), challengeCode: codeFor(p) })),
      notes: s.notes,
      distanceMeters: s.location && placeOf(b.location) ? distanceMeters(s.location, placeOf(b.location)!) : null,
    },
    { bountyId: b.id, submissionId },
  );

  let items: ChecklistResult[];
  let rationale: string;
  let result: Outcome;
  let proofChecks: ProofChecks | null = null;
  if (r.ok) {
    const [w] = await database.select({ verified: users.paypalVerified }).from(users).where(eq(users.id, s.workerId));
    const accountDoubts = [
      ...(w?.verified === false ? ["The worker's PayPal account isn't verified yet, so their pay waits for your review."] : []),
      ...(await submissionDoubts(database, s, b, ordered)),
    ];
    ({ items, proofChecks, result, rationale } = interpret(r.value, b.acceptanceChecklist, ordered.map((p) => ({ code: codeFor(p), source: p.captureSource ?? null, credentials: p.contentCredentials ?? null })), accountDoubts, !!b.checklistExpected?.some((x) => !!x)));
  } else {
    items = b.acceptanceChecklist.map((item) => ({ item, passed: null, reason: "Automatic check unavailable.", confidence: 0 }));
    result = "uncertain";
    rationale = "Hail couldn't check this proof automatically, so the owner will review it. If they don't respond in time, the worker is paid.";
  }
  const confidence = items.length ? Math.min(...items.map((x) => x.confidence ?? 0)) : 0;

  const after = await database.transaction(async (tx) => {
    const [cur] = await tx.select().from(bounties).where(eq(bounties.id, b.id)).for("update");
    if (cur.status !== "verifying") return null;
    await tx.insert(verifications).values({ submissionId, result, checklistResults: items, proofChecks, rationale, confidence, model: r.model, promptVersion: r.promptVersion });
    const event = result === "pass" ? "verify_pass" : result === "fail" ? "verify_fail" : "verify_uncertain";
    return transition(tx, b.id, event, "verifier", { submissionId, result, rationale });
  });
  if (after?.status === "approved") await startPayout(database, b.id);
  return { result, items, rationale };
}

export async function latestVerification(database: DB, submissionId: string) {
  const [v] = await database.select().from(verifications).where(eq(verifications.submissionId, submissionId)).orderBy(desc(verifications.id)).limit(1);
  return v ?? null;
}
