import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import type { DB, Tx } from "@/db/client";
import { ledgerEntries, topups, withdrawals } from "@/db/schema";
import { DomainError } from "@/domain/bounty/service";
import { debitWithdrawal, getBalances, lockOwner } from "@/domain/ledger/ledger";
import { getRefund, PayPalError, refundCapture } from "@/integrations/paypal/client";
import { newId } from "@/lib/ids";

// Withdraw: return unused available balance to the owner as partial refunds of earlier top-ups,
// newest capture first. The full amount is debited from Available first (so it can't be spent
// twice); parts PayPal definitely refuses are credited back. Timeouts and 5xx errors stay
// "pending" so a refund PayPal already processed is never double-credited; the sweeper settles
// them later using the same PayPal-Request-Id (`withdraw_<id>_<topup>`).

export const MIN_WITHDRAW_CENTS = 100;
const SETTLE_GRACE_MS = 30_000;

type RefundPart = { topupId: string; captureId: string; amountCents: number; refundId?: string; status?: string };

const refusedForGood = (e: unknown): e is PayPalError =>
  e instanceof PayPalError && [400, 404, 422].includes(e.status) && e.errorName !== "INSUFFICIENT_FUNDS";

function normalizeRefundStatus(rawStatus: string): "COMPLETED" | "PENDING" | "FAILED" {
  if (rawStatus === "COMPLETED") return "COMPLETED";
  if (rawStatus === "FAILED" || rawStatus === "CANCELLED") return "FAILED";
  return "PENDING";
}

async function attemptRefundPart(withdrawalId: string, part: RefundPart): Promise<{ part: RefundPart; error: string | null }> {
  const isLookup = Boolean(part.refundId && part.status === "PENDING");
  try {
    const r = isLookup
      ? await getRefund(part.refundId!)
      : await refundCapture(part.captureId, part.amountCents, `withdraw_${withdrawalId}_${part.topupId}`, "Hail balance withdrawal");
    return {
      part: { ...part, refundId: r.id ?? part.refundId, status: normalizeRefundStatus(r.status) },
      error: null,
    };
  } catch (e) {
    const msg = e instanceof PayPalError ? `${e.status} ${e.errorName ?? ""}`.trim() : e instanceof Error ? e.message : String(e);
    // Only a definite client rejection on refundCapture rolls back immediately; a failed status lookup
    // for an already-accepted refund (or any timeout/5xx) stays pending so it can never pay twice.
    return {
      part: { ...part, status: !isLookup && refusedForGood(e) ? "FAILED" : isLookup ? "PENDING" : "UNKNOWN" },
      error: msg,
    };
  }
}

async function settleObservedParts(
  tx: Tx,
  input: {
    withdrawalId: string;
    ownerId: string;
    currentParts: RefundPart[];
    observedParts: RefundPart[];
    error: string | null;
  },
) {
  const merged: RefundPart[] = [];
  for (let i = 0; i < input.observedParts.length; i++) {
    const prev = input.currentParts[i];
    const next = input.observedParts[i];
    if (prev?.status === "COMPLETED" || prev?.status === "FAILED") {
      merged.push(prev);
      continue;
    }
    merged.push(next);
    if (next.status === "FAILED") {
      await tx
        .update(topups)
        .set({ refundedCents: sql`${topups.refundedCents} - ${next.amountCents}` })
        .where(eq(topups.id, next.topupId));
      const txnKey = `withdraw-reversal:${input.withdrawalId}:${next.topupId}`;
      await tx
        .insert(ledgerEntries)
        .values([
          {
            ownerId: input.ownerId,
            txnKey,
            account: "paypal_clearing",
            amountCents: -next.amountCents,
            kind: "withdraw",
            memo: "refund failed; returned to available",
          },
          {
            ownerId: input.ownerId,
            txnKey,
            account: "available",
            amountCents: next.amountCents,
            kind: "withdraw",
            memo: "refund failed; returned to available",
          },
        ])
        .onConflictDoNothing();
    }
  }

  const stillPending = merged.some((p) => p.status !== "COMPLETED" && p.status !== "FAILED");
  const allFailed = !stillPending && merged.every((p) => p.status === "FAILED");
  const status: "pending" | "completed" | "failed" = stillPending ? "pending" : allFailed ? "failed" : "completed";

  await tx
    .update(withdrawals)
    .set({ refunds: merged, status, error: input.error })
    .where(eq(withdrawals.id, input.withdrawalId));

  const refundedCents = merged.filter((p) => p.status === "COMPLETED").reduce((s, p) => s + p.amountCents, 0);
  return { status, parts: merged, refundedCents };
}

export async function withdraw(database: DB, ownerId: string, amountCents: number) {
  if (!Number.isInteger(amountCents) || amountCents < MIN_WITHDRAW_CENTS) throw new DomainError("invalid_request", "Withdraw at least $1.00.");
  const id = newId("wdr");

  // 1. Reserve: debit Available and allocate across refundable captures, newest first.
  const plan = await database.transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    const { availableCents } = await getBalances(tx, ownerId);
    if (availableCents < amountCents) throw new DomainError("insufficient_funds", `You can withdraw up to $${(availableCents / 100).toFixed(2)}. Money set aside for tasks can't be withdrawn.`);
    const caps = await tx
      .select()
      .from(topups)
      .where(and(eq(topups.ownerId, ownerId), eq(topups.status, "captured"), gt(sql`${topups.amountCents} - ${topups.refundedCents}`, 0)))
      .orderBy(desc(topups.capturedAt))
      .for("update");
    const refundable = caps.reduce((s, t) => s + (t.amountCents - t.refundedCents), 0);
    if (refundable < amountCents) throw new DomainError("invalid_state", `Only $${(refundable / 100).toFixed(2)} of your top-ups can still be refunded to PayPal.`);
    let left = amountCents;
    const parts: RefundPart[] = [];
    for (const t of caps) {
      if (!left) break;
      const take = Math.min(left, t.amountCents - t.refundedCents);
      parts.push({ topupId: t.id, captureId: t.captureId!, amountCents: take });
      left -= take;
    }
    await tx.insert(withdrawals).values({ id, ownerId, amountCents, status: "pending", refunds: parts });
    await debitWithdrawal(tx, ownerId, id, amountCents);
    // Mark the allocation as refunded up front so two withdrawals can't use the same capture amount.
    for (const p of parts) await tx.update(topups).set({ refundedCents: sql`${topups.refundedCents} + ${p.amountCents}` }).where(eq(topups.id, p.topupId));
    return parts;
  });

  // 2. Refund each part (idempotent on withdraw_<id>_<topup>).
  const observed: RefundPart[] = [];
  let error: string | null = null;
  for (const p of plan) {
    const res = await attemptRefundPart(id, p);
    observed.push(res.part);
    if (res.error) error = res.error;
  }

  // 3. Settle definite outcomes; leave uncertain timeouts pending for the sweeper.
  const settled = await database.transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    const [cur] = await tx.select().from(withdrawals).where(eq(withdrawals.id, id)).for("update");
    return settleObservedParts(tx, {
      withdrawalId: id,
      ownerId,
      currentParts: cur?.refunds ?? plan,
      observedParts: observed,
      error,
    });
  });
  return { id, amountCents, status: settled.status, refundedCents: settled.refundedCents, parts: settled.parts };
}

/** Recovers withdrawals left in `pending` by a crash, a PayPal `PENDING` refund, or a network timeout. */
export async function settlePendingWithdrawals(database: DB, now = new Date()) {
  const cutoff = new Date(now.getTime() - SETTLE_GRACE_MS);
  const open = await database
    .select()
    .from(withdrawals)
    .where(and(eq(withdrawals.status, "pending"), lt(withdrawals.createdAt, cutoff)));

  let settled = 0;
  for (const w of open) {
    const observed: RefundPart[] = [];
    let error: string | null = null;
    for (const p of w.refunds) {
      if (p.status === "COMPLETED" || p.status === "FAILED") {
        observed.push(p);
        continue;
      }
      const res = await attemptRefundPart(w.id, p);
      observed.push(res.part);
      if (res.error) error = res.error;
    }

    const after = await database.transaction(async (tx) => {
      await lockOwner(tx, w.ownerId);
      const [cur] = await tx.select().from(withdrawals).where(eq(withdrawals.id, w.id)).for("update");
      if (!cur || cur.status !== "pending") return null;
      return settleObservedParts(tx, {
        withdrawalId: w.id,
        ownerId: w.ownerId,
        currentParts: cur.refunds,
        observedParts: observed,
        error,
      });
    });
    if (after && after.status !== "pending") settled++;
  }
  return { checked: open.length, settled };
}

export function describeWithdrawalOutcome(r: {
  amountCents: number;
  status: "pending" | "completed" | "failed";
  refundedCents: number;
  parts: RefundPart[];
}): { ok?: string; error?: string } {
  const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const failedCents = r.parts.filter((p) => p.status === "FAILED").reduce((s, p) => s + p.amountCents, 0);
  const pendingCents = r.parts.filter((p) => p.status !== "COMPLETED" && p.status !== "FAILED").reduce((s, p) => s + p.amountCents, 0);

  if (r.status === "pending") {
    if (r.refundedCents > 0 && failedCents > 0) {
      return {
        error: `${usd(r.refundedCents)} is on its way to PayPal, ${usd(pendingCents)} is still being processed (please don't submit it again; check your Balance page), and ${usd(failedCents)} couldn't be refunded and is back in your available balance.`,
      };
    }
    if (r.refundedCents > 0) {
      return {
        ok: `${usd(r.refundedCents)} is on its way back to your PayPal account, and ${usd(pendingCents)} is still being processed. Please don't submit it again — check your Balance page for updates.`,
      };
    }
    if (failedCents > 0) {
      return {
        error: `${usd(pendingCents)} is still being processed with PayPal (please don't submit it again; check your Balance page), and ${usd(failedCents)} couldn't be refunded and is back in your available balance.`,
      };
    }
    return {
      ok: `Your ${usd(pendingCents || r.amountCents)} withdrawal is being processed with PayPal. Please don't submit it again — check your Balance page for updates.`,
    };
  }
  if (r.refundedCents === r.amountCents) {
    return { ok: `${usd(r.refundedCents)} is on its way back to your PayPal account.` };
  }
  if (r.refundedCents > 0) {
    return { error: `Only ${usd(r.refundedCents)} could be refunded. The rest is back in your available balance.` };
  }
  return { error: "PayPal couldn't process the refund. Nothing was withdrawn; please try again later." };
}

export async function listWithdrawals(database: DB, ownerId: string) {
  return database.select().from(withdrawals).where(eq(withdrawals.ownerId, ownerId)).orderBy(desc(withdrawals.createdAt)).limit(20);
}
