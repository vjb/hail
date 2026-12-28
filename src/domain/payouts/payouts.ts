import { and, desc, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import { bounties, payouts, submissions, users } from "@/db/schema";
import { DomainError } from "@/domain/bounty/service";
import { transition } from "@/domain/bounty/state";
import { payBounty } from "@/domain/ledger/ledger";
import { createPayout, getPayoutBatch, PayPalError } from "@/integrations/paypal/client";
import { newId } from "@/lib/ids";

// Worker payouts through PayPal Payouts. Exactly one payout row per bounty (unique constraint).
// sender_batch_id = payout_<bounty_id>; PayPal rejects a reused ID, which we treat as
// "already sent" and recover the batch from the error's link.
//
// Held funds move only when PayPal reports SUCCESS. A payout that fails or comes back leaves the money
// held and puts the bounty in payout_failed, until the owner sends it again (retryPayout). Each new
// attempt has its own ID (payout_<bounty_id>_r2, _r3 ...), so late news about an old one can't touch it.

type PayoutRow = typeof payouts.$inferSelect;

const BATCH_PREFIX = "payout_";
/** The item ID we give PayPal for this attempt; its events carry it back. */
const senderItemIdOf = (p: PayoutRow) => p.senderBatchId.slice(BATCH_PREFIX.length);

/** The payout a PayPal event is about, or null when the event is for an attempt that has been replaced. */
export async function payoutForSenderItem(database: DB, senderItemId: string) {
  const [p] = await database.select().from(payouts).where(eq(payouts.senderBatchId, BATCH_PREFIX + senderItemId));
  return p ?? null;
}

/** approved → paying: records the payout and sends it. Safe to call again (retries a stuck send). */
export async function startPayout(database: DB, bountyId: string) {
  const row = await database.transaction(async (tx) => {
    const [b] = await tx.select().from(bounties).where(eq(bounties.id, bountyId)).for("update");
    if (!b) return null;
    const [existing] = await tx.select().from(payouts).where(eq(payouts.bountyId, bountyId));
    if (existing) return existing;
    if (b.status !== "approved") return null;
    const [sub] = await tx.select().from(submissions).where(eq(submissions.bountyId, bountyId)).orderBy(desc(submissions.createdAt)).limit(1);
    if (!sub) throw new Error(`approved bounty ${bountyId} has no submission`);
    const [w] = await tx.select().from(users).where(eq(users.id, sub.workerId));
    if (!w?.paypalEmail) throw new Error(`worker ${sub.workerId} has no PayPal email`);
    const [p] = await tx
      .insert(payouts)
      .values({ id: newId("pay"), bountyId, workerId: w.id, receiverEmail: w.paypalEmail, senderBatchId: BATCH_PREFIX + bountyId, amountCents: b.rewardCents * b.spots, status: "pending" })
      .returning();
    await transition(tx, bountyId, "start_payout", "system", { payoutId: p.id });
    return p;
  });
  if (!row || row.status !== "pending") return row;
  return sendPayout(database, row);
}

/**
 * PayPal looked at the request and said no, so nothing was sent and sending it again unchanged won't help.
 * Not counted: outages, rate limits, sign-in trouble, and too little in Hail's own PayPal account. Those
 * can clear up, so the payout stays pending and the sweeper tries again.
 */
const refusedForGood = (e: unknown): e is PayPalError => e instanceof PayPalError && [400, 404, 422].includes(e.status) && e.errorName !== "INSUFFICIENT_FUNDS";

async function sendPayout(database: DB, p: PayoutRow) {
  const [b] = await database.select({ title: bounties.title }).from(bounties).where(eq(bounties.id, p.bountyId));
  try {
    const batch = await createPayout({
      senderBatchId: p.senderBatchId,
      senderItemId: senderItemIdOf(p),
      receiverEmail: p.receiverEmail,
      amountCents: p.amountCents,
      note: `Hail: thanks for completing "${b?.title ?? "a task"}".`.slice(0, 900),
      subject: "You've been paid by Hail (PayPal sandbox)",
    });
    const [u] = await database
      .update(payouts)
      .set({ status: "sent", batchId: batch.batch_header.payout_batch_id, itemId: batch.items?.[0]?.payout_item_id ?? null, updatedAt: new Date(), lastError: null })
      .where(eq(payouts.id, p.id))
      .returning();
    return u;
  } catch (e) {
    if (e instanceof PayPalError && e.errorName === "USER_BUSINESS_ERROR") {
      // Already sent with this sender_batch_id: recover the batch ID from the error's link if present.
      const links = (e.body as { links?: Array<{ href: string }> } | undefined)?.links ?? [];
      const batchId = links.map((l) => /\/v1\/payments\/payouts\/([A-Z0-9]+)/.exec(l.href)?.[1]).find(Boolean) ?? p.batchId;
      const [u] = await database.update(payouts).set({ status: "sent", batchId: batchId ?? null, updatedAt: new Date(), lastError: batchId ? null : "duplicate send; batch unknown" }).where(eq(payouts.id, p.id)).returning();
      return u;
    }
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[payout] send failed", p.id, msg);
    const [u] = await database.update(payouts).set({ lastError: msg.slice(0, 500), updatedAt: new Date() }).where(eq(payouts.id, p.id)).returning();
    if (refusedForGood(e)) return (await recordPayoutStatus(database, p.id, "FAILED")) ?? u;
    return u;
  }
}

const ITEM_STATUS: Record<string, PayoutRow["status"]> = {
  SUCCESS: "succeeded",
  FAILED: "failed",
  UNCLAIMED: "unclaimed",
  RETURNED: "returned",
  BLOCKED: "blocked",
  REFUNDED: "returned",
  REVERSED: "returned",
  ONHOLD: "sent",
  PENDING: "sent",
};

/** PayPal has finished with these and the worker doesn't have the money. */
const NOT_PAID: readonly PayoutRow["status"][] = ["failed", "returned", "blocked"];

/**
 * paying → paid once PayPal reports the item SUCCESS: moves held funds to payouts_sent.
 * paying → payout_failed when it failed, was blocked or came back: the funds stay held.
 * An unclaimed payout is still in flight: PayPal returns it after 30 days. Idempotent.
 */
export async function recordPayoutStatus(database: DB, payoutId: string, itemStatus: string, itemId?: string) {
  const status = ITEM_STATUS[itemStatus] ?? "sent";
  return database.transaction(async (tx) => {
    const [p] = await tx.select().from(payouts).where(eq(payouts.id, payoutId)).for("update");
    if (!p || p.status === "succeeded") return p;
    // Only a success may change a failed payout; anything else is old or repeated news.
    if (NOT_PAID.includes(p.status) && status !== "succeeded") return p;
    await tx.update(payouts).set({ status, itemId: itemId ?? p.itemId, updatedAt: new Date() }).where(eq(payouts.id, p.id));
    const [b] = await tx.select().from(bounties).where(eq(bounties.id, p.bountyId)).for("update");
    if (status === "succeeded") {
      await payBounty(tx, b.ownerId, b.id, p.amountCents, p.batchId ?? p.senderBatchId);
      if (b.status === "paying" || b.status === "payout_failed") await transition(tx, b.id, "payout_succeeded", "system", { payoutId: p.id, batchId: p.batchId });
    } else if (NOT_PAID.includes(status) && b.status === "paying") {
      const rationale = `PayPal reported the payout as ${itemStatus.toLowerCase()}. The money is still set aside for the worker.`;
      await transition(tx, b.id, "payout_failed", "system", { payoutId: p.id, batchId: p.batchId, rationale });
    }
    return { ...p, status };
  });
}

/** What PayPal says about a sent payout right now; null when it doesn't say. */
async function askPayPal(p: PayoutRow, batchId: string) {
  const batch = await getPayoutBatch(batchId);
  const item = batch.items?.find((i) => i.payout_item.sender_item_id === senderItemIdOf(p)) ?? batch.items?.[0];
  // PayPal can refuse a whole batch without reporting on its items.
  const status = item?.transaction_status ?? (["DENIED", "CANCELED"].includes(batch.batch_header.batch_status) ? "FAILED" : null);
  return status ? { status, itemId: item?.payout_item_id } : null;
}

/**
 * The owner sends a failed payout again, to the PayPal address the worker has now. PayPal is asked
 * about the old attempt first, so a payout that did arrive after all is never sent twice.
 */
export async function retryPayout(database: DB, ownerId: string, bountyId: string) {
  const [b] = await database.select().from(bounties).where(eq(bounties.id, bountyId));
  if (!b) throw new DomainError("not_found", "No such task.");
  if (b.ownerId !== ownerId) throw new DomainError("forbidden", "This task belongs to another owner.");
  const old = await payoutForBounty(database, bountyId);
  if (b.status !== "payout_failed" || !old) throw new DomainError("invalid_state", "This task has no failed payout to send again.");
  if (old.batchId) {
    const now = await askPayPal(old, old.batchId); // if PayPal can't be reached this throws, and nothing is sent
    if (now?.status === "SUCCESS") return recordPayoutStatus(database, old.id, now.status, now.itemId);
    if (!now || !NOT_PAID.includes(ITEM_STATUS[now.status])) throw new DomainError("invalid_state", "PayPal hasn't finished with the earlier payout, so it can't be sent again yet.");
  }
  const row = await database.transaction(async (tx) => {
    const [locked] = await tx.select().from(bounties).where(eq(bounties.id, bountyId)).for("update");
    const [p] = await tx.select().from(payouts).where(eq(payouts.bountyId, bountyId)).for("update");
    // Someone else got here first (a second click, or a late success).
    if (locked.status !== "payout_failed" || p.senderBatchId !== old.senderBatchId) return null;
    const [w] = await tx.select().from(users).where(eq(users.id, p.workerId));
    const attempt = Number(/_r(\d+)$/.exec(p.senderBatchId)?.[1] ?? 1) + 1;
    const [next] = await tx
      .update(payouts)
      .set({ status: "pending", senderBatchId: `${BATCH_PREFIX}${bountyId}_r${attempt}`, batchId: null, itemId: null, lastError: null, receiverEmail: w?.paypalEmail ?? p.receiverEmail, updatedAt: new Date() })
      .where(eq(payouts.id, p.id))
      .returning();
    await transition(tx, bountyId, "retry_payout", `owner:${ownerId}`, { payoutId: p.id, attempt });
    return next;
  });
  if (!row) throw new DomainError("invalid_state", "This payout is already being sent again.");
  return sendPayout(database, row);
}

/** Polls PayPal for payouts still in flight, unclaimed ones included (and retries sends that never reached PayPal). */
export async function pollPayouts(database: DB, onlyBountyId?: string) {
  const conds = [inArray(payouts.status, ["pending", "sent", "unclaimed"])];
  if (onlyBountyId) conds.push(eq(payouts.bountyId, onlyBountyId));
  const open = await database.select().from(payouts).where(and(...conds));
  let settled = 0;
  for (const p of open) {
    if (p.status === "pending" || !p.batchId) {
      await sendPayout(database, p);
      continue;
    }
    try {
      const now = await askPayPal(p, p.batchId);
      const r = now && (await recordPayoutStatus(database, p.id, now.status, now.itemId));
      if (r?.status === "succeeded") settled++;
    } catch (e) {
      console.error("[payout] poll failed", p.id, e instanceof Error ? e.message : e);
    }
  }
  return { checked: open.length, settled };
}

/** After sending, PayPal sandbox usually settles in seconds: poll briefly so the worker sees "Paid" fast. */
export async function settleSoon(database: DB, bountyId: string, attempts = 8, delayMs = 3000) {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    const { settled } = await pollPayouts(database, bountyId);
    if (settled) return true;
    const [p] = await database.select({ status: payouts.status }).from(payouts).where(eq(payouts.bountyId, bountyId));
    if (!p || !["pending", "sent"].includes(p.status)) return false;
  }
  return false;
}

export async function payoutForBounty(database: DB, bountyId: string) {
  const [p] = await database.select().from(payouts).where(eq(payouts.bountyId, bountyId));
  return p ?? null;
}

