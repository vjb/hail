import type { Hail, Job, NewJob } from "./hail.ts";
import { messageOf, ServiceError, type Sleep } from "./http.ts";
import { authorizationOf, dollars, type Authorization, type Order, type PayPal } from "./paypal.ts";

// One purchase, start to finish: hold the money, have a person inspect the item, then pay or let go.
// The rule is one line of code: pay only if Hail says every checklist item was met. The adviser
// (Claude) returns text for the log and nothing else, so it can't move money.

export type Outcome =
  | "nothing_held" // the buyer never approved, or PayPal refused the hold
  | "voided" // the hold was released; the buyer paid nothing
  | "seller_paid"
  | "refunded" // captured, but the seller couldn't be paid, so the buyer got it back
  | "void_failed" // the hold may still be there
  | "needs_attention"; // money moved and we can't prove where it ended up

export type Receipt = {
  purchaseId: string;
  outcome: Outcome;
  reason: string;
  /** Anything that went wrong on the way, including steps that were tried and failed. */
  problems: string[];
  orderId?: string;
  authorizationId?: string;
  jobId?: string;
  captureId?: string;
  payoutBatchId?: string;
};

export type PurchaseInput = { id: string; description: string; amountCents: number; sellerEmail: string; job: NewJob };

export type Deps = {
  paypal: PayPal;
  hail: Hail;
  sleep: Sleep;
  log: (line: string) => void;
  /** Opinion only. Its return value is logged and never read by a decision. */
  advise?: (job: Job) => Promise<string>;
  now?: () => number;
  approvalWaitMs?: number;
  jobWaitMs?: number;
  settleWaitMs?: number;
  pollMs?: number;
  /** Aborting stops the waiting, which then cleans up like any other failure. */
  signal?: AbortSignal;
};

/** Work Hail has accepted: `result` is final from here on. */
const ACCEPTED = ["approved", "paying", "paid", "payout_failed"];
const ENDED = ["blocked", "rejected_by_owner", "expired", "cancelled"];
const PAYOUT_FAILED = ["FAILED", "RETURNED", "BLOCKED", "REFUNDED", "REVERSED"];

export async function runPurchase(input: PurchaseInput, deps: Deps): Promise<Receipt> {
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(input.id)) throw new Error("A purchase ID is 1 to 24 letters, digits, dashes or underscores.");
  const { paypal, hail, log } = deps;
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 15_000;
  // Fixed for the life of the purchase, so repeating any step can't do it twice.
  const key = (step: string) => `${input.id}-${step}`;
  const receipt: Receipt = { purchaseId: input.id, outcome: "nothing_held", reason: "", problems: [] };
  const finish = (outcome: Outcome, reason: string) => {
    receipt.outcome = outcome;
    receipt.reason = reason;
    return receipt;
  };

  /** Polls until `check` returns a value or time runs out (null). */
  const waitFor = async <T>(ms: number, check: () => Promise<T | null>): Promise<T | null> => {
    const end = now() + ms;
    for (;;) {
      deps.signal?.throwIfAborted();
      const v = await check();
      if (v !== null) return v;
      if (now() >= end) return null;
      await deps.sleep(pollMs);
    }
  };

  /** Lets the buyer's money go, and says so only if PayPal confirmed it. */
  const release = async (auth: Authorization, reason: string) => {
    try {
      await paypal.void(key("void"), auth.id);
      return finish("voided", reason);
    } catch (e) {
      receipt.problems.push(messageOf(e));
      return finish("void_failed", `${reason} PayPal did NOT confirm that the $${dollars(input.amountCents)} hold was released. Check authorization ${auth.id} and void it by hand.`);
    }
  };

  // 1. Hold the money. Nothing is held until the buyer approves and we authorize.
  let auth: Authorization | undefined;
  try {
    const order = await paypal.createOrder(key("order"), input.amountCents, input.description);
    receipt.orderId = order.id;
    const link = order.links?.find((l) => l.rel === "payer-action" || l.rel === "approve")?.href;
    if (link && new URL(link).origin !== "https://www.sandbox.paypal.com") throw new Error("PayPal returned an approval link outside the sandbox.");
    if (link) log(`Approve the hold with your sandbox buyer account: ${link}`);
    const ready = await waitFor<Order>(deps.approvalWaitMs ?? 10 * 60_000, async () => {
      const o = await paypal.getOrder(order.id);
      return o.status === "APPROVED" || o.status === "COMPLETED" ? o : null;
    });
    if (!ready) return finish("nothing_held", "The buyer didn't approve the hold in time.");
    // COMPLETED here means an earlier run of this same purchase already placed the hold.
    auth = authorizationOf(ready) ?? (await placeHold(order.id));
  } catch (e) {
    receipt.problems.push(messageOf(e));
    return finish(receipt.outcome, receipt.reason || "The hold wasn't placed.");
  }
  if (!auth) return receipt;
  receipt.authorizationId = auth.id;
  if (auth.status === "DENIED" || auth.status === "VOIDED") return finish("nothing_held", `PayPal says the hold is ${auth.status}.`);
  if (auth.status === "CAPTURED" || auth.status === "PARTIALLY_CAPTURED") return finish("needs_attention", "An earlier run of this purchase already captured the money. Check PayPal before doing anything else.");
  if (auth.status !== "CREATED") return release(auth, `PayPal says the hold is ${auth.status}, not ready to use.`);
  log(`$${dollars(input.amountCents)} is on hold.`);

  async function placeHold(orderId: string) {
    try {
      const placed = authorizationOf(await paypal.authorize(key("authorize"), orderId));
      if (placed) return placed;
      throw new Error("PayPal's answer named no hold.");
    } catch (e) {
      // The hold may exist even though we saw an error, so look before saying it doesn't.
      receipt.problems.push(messageOf(e));
      try {
        const found = authorizationOf(await paypal.getOrder(orderId));
        if (!found) finish("nothing_held", "PayPal didn't place the hold.");
        return found;
      } catch (e2) {
        receipt.problems.push(messageOf(e2));
        finish("void_failed", `A hold may exist on order ${orderId} and couldn't be checked. Look it up in the PayPal sandbox.`);
        return undefined;
      }
    }
  }

  // 2. Have a person look at the item. Any failure or timeout cancels the job and releases the hold.
  let job: Job | null = null;
  try {
    job = await hail.post(key("job"), input.job);
    receipt.jobId = job.id;
    log(`Job ${job.id} is ${job.status}.`);
    let last = job.status;
    const done = await waitFor<Job>(deps.jobWaitMs ?? 60 * 60_000, async () => {
      job = await hail.get(receipt.jobId!);
      if (job.status !== last) log(`Job ${job.id} is ${(last = job.status)}.`);
      return (ACCEPTED.includes(job.status) && job.result) || ENDED.includes(job.status) ? job : null;
    });
    if (!done) throw new Error("Nobody finished the inspection in time.");
    job = done;
  } catch (e) {
    const reason = messageOf(e);
    receipt.problems.push(reason);
    if (receipt.jobId) {
      try {
        await hail.cancel(receipt.jobId, key("cancel"));
      } catch (e2) {
        receipt.problems.push(`${messageOf(e2)}. The job may still run, and its reward may still be paid.`);
      }
    } else if (e instanceof ServiceError && e.uncertain) receipt.problems.push("The job may have been posted anyway. Check the Hail dashboard.");
    return release(auth, `The inspection didn't finish: ${reason}`);
  }

  if (deps.advise && job.result) {
    try {
      log(`Claude's opinion (not used to decide): ${await deps.advise(job)}`);
    } catch (e) {
      log(`No opinion from Claude: ${messageOf(e)}`);
    }
  }

  // 3. Decide. This is the whole rule.
  if (job.result?.checklist_met !== true) {
    const unmet = job.result?.checklist.filter((c) => c.passed !== true).map((c) => c.item) ?? [];
    return release(auth, job.result ? `Not everything on the checklist was met: ${unmet.join("; ")}.` : `The job ended as ${job.status}.`);
  }

  // 4. Take the money, and check that PayPal finished taking it before sending any on.
  let capture;
  try {
    capture = await paypal.capture(key("capture"), auth.id, input.amountCents);
  } catch (e) {
    receipt.problems.push(messageOf(e));
    await release(auth, "The money couldn't be captured, so the seller wasn't paid.");
    // No answer, and no release either: the capture itself may have gone through.
    if (receipt.outcome === "void_failed" && e instanceof ServiceError && e.uncertain)
      finish("needs_attention", `The money may have been captured. The seller was not paid. Check authorization ${auth.id}.`);
    return receipt;
  }
  receipt.captureId = capture.id;
  const settleMs = deps.settleWaitMs ?? 2 * 60_000;
  try {
    if (capture.status === "PENDING") {
      const id = capture.id;
      capture = (await settle(async () => {
        const c = await paypal.getCapture(id);
        return c.status === "PENDING" ? null : c;
      })) ?? capture;
    }
  } catch (e) {
    receipt.problems.push(messageOf(e));
  }
  if (capture.status === "DECLINED" || capture.status === "FAILED") return release(auth, `PayPal ${capture.status.toLowerCase()} the capture, so the seller wasn't paid.`);
  if (capture.status !== "COMPLETED") return finish("needs_attention", `The capture is ${capture.status}, not finished. The seller was not paid. Check capture ${capture.id}.`);
  log("The money was captured.");

  // 5. Pay the seller. If that definitely failed, the buyer gets the money back.
  const captureId = capture.id;
  const refund = async (reason: string) => {
    try {
      const r = await paypal.refund(key("refund"), captureId, input.amountCents);
      if (r.status === "COMPLETED") return finish("refunded", reason);
      return finish("needs_attention", `${reason} The refund is ${r.status}, not finished. Check refund ${r.id}.`);
    } catch (e) {
      receipt.problems.push(messageOf(e));
      return finish("needs_attention", `${reason} The refund FAILED too: refund capture ${captureId} by hand.`);
    }
  };
  /** Like waitFor, but not stopped by an abort: once money has moved, see it through. */
  async function settle<T>(check: () => Promise<T | null>): Promise<T | null> {
    const end = now() + settleMs;
    for (;;) {
      const v = await check();
      if (v !== null) return v;
      if (now() >= end) return null;
      await deps.sleep(Math.min(pollMs, 3000));
    }
  }

  try {
    receipt.payoutBatchId = await paypal.payout(key("payout"), input.sellerEmail, input.amountCents, input.description);
  } catch (e) {
    receipt.problems.push(messageOf(e));
    if (e instanceof ServiceError && !e.uncertain) return refund("PayPal refused to pay the seller.");
    // Refunding now could pay out twice if the payout did go through.
    return finish("needs_attention", `It isn't known whether the seller was paid. Look for payout batch "${key("payout")}" before refunding capture ${captureId}.`);
  }

  const batchId = receipt.payoutBatchId;
  let state: { status: string; itemId?: string } | null = null;
  try {
    state = await settle(async () => {
      const b = await paypal.getPayout(batchId);
      const item = b.items?.[0];
      if (b.batch_header.batch_status === "DENIED" || b.batch_header.batch_status === "CANCELED") return { status: "FAILED" };
      const s = item?.transaction_status;
      return s === "SUCCESS" || s === "UNCLAIMED" || PAYOUT_FAILED.includes(s ?? "") ? { status: s!, itemId: item?.payout_item_id } : null;
    });
    if (state?.status === "UNCLAIMED" && state.itemId) {
      // The seller has no PayPal account at this address. Take the payout back before refunding.
      const back = await paypal.cancelUnclaimed(state.itemId);
      state = { status: back.transaction_status ?? "UNCLAIMED", itemId: state.itemId };
    }
  } catch (e) {
    receipt.problems.push(messageOf(e));
  }
  if (state?.status === "SUCCESS") return finish("seller_paid", "Every checklist item was met, and PayPal reports the seller was paid.");
  if (state && PAYOUT_FAILED.includes(state.status)) return refund(`The seller's payout ended as ${state.status}.`);
  return finish("needs_attention", `The seller's payout is ${state?.status ?? "still in progress"}. Check payout batch ${batchId} before refunding capture ${captureId}.`);
}
