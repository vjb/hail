import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PAYPAL_SANDBOX } from "../src/paypal.ts";
import { runPurchase, type PurchaseInput } from "../src/purchase.ts";
import { auth, jobResult, payoutItem, world } from "./fakes.ts";

// PayPal and Hail are FAKES in this file: they prove the buyer's logic, not the real services.

const VOID = "POST /v2/payments/authorizations/AUTH1/void";
const CAPTURE = "POST /v2/payments/authorizations/AUTH1/capture";
const PAYOUT = "POST /v1/payments/payouts";
const REFUND = "POST /v2/payments/captures/CAP1/refund";
const CANCEL = "POST /api/v1/bounties/bty_1/cancel";
const JOB = "GET /api/v1/bounties/bty_1";

const input: PurchaseInput = {
  id: "buy-1",
  description: "Example",
  amountCents: 12000,
  sellerEmail: "seller@example.com",
  job: { title: "t", instructions: "i", deliverables: [{ type: "photo", description: "d" }], acceptance_checklist: [{ item: "The serial matches", expected: "X1" }], reward_cents: 2500, expires_in_minutes: 60 },
};

test("every item met: capture, then pay the seller", async () => {
  const w = world();
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "seller_paid");
  assert.equal(w.made(PAYOUT)[0].body.items[0].amount.value, "120.00");
  assert.equal(w.made(VOID).length + w.made(REFUND).length, 0);
});

test("an item not met: the hold is voided and nothing is captured", async () => {
  const w = world({ [JOB]: { body: { id: "bty_1", status: "paid", result: jobResult(false) } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "voided");
  assert.match(r.reason, /The serial matches/);
  assert.equal(w.made(CAPTURE).length, 0);
});

for (const status of ["blocked", "rejected_by_owner", "expired", "cancelled"]) {
  test(`a job that ends as ${status}: the hold is voided`, async () => {
    const w = world({ [JOB]: { body: { id: "bty_1", status, result: null } } });
    assert.equal((await runPurchase(input, w.deps)).outcome, "voided");
    assert.equal(w.made(CAPTURE).length, 0);
  });
}

test("nobody finishes in time: the job is cancelled and the hold is voided", async () => {
  const w = world({ [JOB]: { body: { id: "bty_1", status: "open", result: null } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "voided");
  assert.equal(w.made(CANCEL).length, 1);
  assert.equal(w.made(VOID).length, 1);
});

test("a claimed job can't be cancelled: the hold is still voided and the receipt says so", async () => {
  const w = world({
    [JOB]: { body: { id: "bty_1", status: "claimed", result: null } },
    [CANCEL]: { status: 409, body: { error: { code: "invalid_state", message: "Already claimed." } } },
  });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "voided");
  assert.match(r.problems.join(" "), /reward may still be paid/);
});

test("Hail refuses the job: the hold is voided", async () => {
  const w = world({ "POST /api/v1/bounties": { status: 402, body: { error: { code: "insufficient_funds", message: "Too little." } } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "voided");
});

test("Hail stops answering mid-job: the job is cancelled and the hold is voided", async () => {
  const w = world({ [JOB]: "no answer" });
  assert.equal((await runPurchase(input, w.deps)).outcome, "voided");
  assert.equal(w.made(CANCEL).length, 1);
});

test("stopped by the user while waiting: the job is cancelled and the hold is voided", async () => {
  const stop = new AbortController();
  const w = world({ [JOB]: () => (stop.abort(new Error("Stopped by the user")), { body: { id: "bty_1", status: "open", result: null } }) });
  const r = await runPurchase(input, { ...w.deps, signal: stop.signal });
  assert.equal(r.outcome, "voided");
  assert.equal(w.made(CANCEL).length, 1);
});

test("a failed void is reported as failed, never as voided", async () => {
  const w = world({ [JOB]: { body: { id: "bty_1", status: "expired", result: null } }, [VOID]: { status: 403, body: { name: "NOT_AUTHORIZED" } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "void_failed");
  assert.match(r.reason, /AUTH1/);
  assert.match(r.problems.join(" "), /NOT_AUTHORIZED/);
});

test("the hold's answer is lost: the hold is looked up and used, not forgotten", async () => {
  const w = world({
    "POST /v2/checkout/orders/ORDER1/authorize": "no answer",
    "GET /v2/checkout/orders/ORDER1": (n) => ({ body: { id: "ORDER1", status: n === 1 ? "APPROVED" : "COMPLETED", ...(n === 1 ? {} : auth()) } }),
    [JOB]: { body: { id: "bty_1", status: "expired", result: null } },
  });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "voided");
  assert.equal(r.authorizationId, "AUTH1");
});

test("the buyer never approves: no hold, no job", async () => {
  const w = world({ "GET /v2/checkout/orders/ORDER1": { body: { id: "ORDER1", status: "PAYER_ACTION_REQUIRED" } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "nothing_held");
  assert.equal(w.made("POST /api/v1/bounties").length, 0);
});

test("a pending capture is waited for before the seller is paid", async () => {
  const w = world({ [CAPTURE]: { body: { id: "CAP1", status: "PENDING" } }, "GET /v2/payments/captures/CAP1": (n) => ({ body: { id: "CAP1", status: n < 3 ? "PENDING" : "COMPLETED" } }) });
  assert.equal((await runPurchase(input, w.deps)).outcome, "seller_paid");
});

test("a capture that never finishes: the seller is not paid", async () => {
  const w = world({ [CAPTURE]: { body: { id: "CAP1", status: "PENDING" } }, "GET /v2/payments/captures/CAP1": { body: { id: "CAP1", status: "PENDING" } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "needs_attention");
  assert.equal(w.made(PAYOUT).length, 0);
});

test("a declined capture: the seller is not paid and the hold is voided", async () => {
  const w = world({ [CAPTURE]: { body: { id: "CAP1", status: "DECLINED" } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "voided");
  assert.equal(w.made(PAYOUT).length, 0);
});

test("no answer to the capture and the void refused: the receipt says the money may be captured", async () => {
  const w = world({ [CAPTURE]: "no answer", [VOID]: { status: 422, body: { name: "UNPROCESSABLE_ENTITY" } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "needs_attention");
  assert.match(r.reason, /may have been captured/);
  assert.equal(w.made(PAYOUT).length, 0);
});

test("PayPal refuses the payout: the buyer is refunded", async () => {
  const w = world({ [PAYOUT]: { status: 422, body: { name: "INSUFFICIENT_FUNDS" } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "refunded");
  assert.equal(w.made(REFUND)[0].body.amount.value, "120.00");
});

for (const status of ["FAILED", "RETURNED", "BLOCKED"]) {
  test(`the payout ends as ${status}: the buyer is refunded`, async () => {
    const w = world({ "GET /v1/payments/payouts/BATCH1": payoutItem(status) });
    assert.equal((await runPurchase(input, w.deps)).outcome, "refunded");
  });
}

test("an unclaimed payout is taken back first, then the buyer is refunded", async () => {
  const back = "POST /v1/payments/payouts-item/ITEM1/cancel";
  const w = world({ "GET /v1/payments/payouts/BATCH1": payoutItem("UNCLAIMED"), [back]: { body: { payout_item_id: "ITEM1", transaction_status: "RETURNED" } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "refunded");
  assert.equal(w.made(back).length, 1);
});

test("an unclaimed payout that can't be taken back: no refund, because the seller could still claim it", async () => {
  const w = world({ "GET /v1/payments/payouts/BATCH1": payoutItem("UNCLAIMED"), "POST /v1/payments/payouts-item/ITEM1/cancel": { status: 400, body: { name: "ITEM_ALREADY_CANCELLED" } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "needs_attention");
  assert.equal(w.made(REFUND).length, 0);
});

test("no answer to the payout: no refund, because the seller may have been paid", async () => {
  const w = world({ [PAYOUT]: "no answer" });
  assert.equal((await runPurchase(input, w.deps)).outcome, "needs_attention");
  assert.equal(w.made(REFUND).length, 0);
});

test("a refund that fails is reported, not hidden", async () => {
  const w = world({ [PAYOUT]: { status: 422, body: { name: "INSUFFICIENT_FUNDS" } }, [REFUND]: { status: 422, body: { name: "UNPROCESSABLE_ENTITY" } } });
  const r = await runPurchase(input, w.deps);
  assert.equal(r.outcome, "needs_attention");
  assert.match(r.reason, /refund capture CAP1 by hand/);
});

test("request IDs are fixed per purchase, so a retry or a second run repeats them", async () => {
  const ids = async () => {
    const w = world({ [CAPTURE]: (n) => (n === 1 ? "no answer" : { body: { id: "CAP1", status: "COMPLETED" } }) });
    await runPurchase(input, w.deps);
    return w.calls.filter((c) => c.method === "POST").map((c) => c.headers["PayPal-Request-Id"] ?? c.headers["Idempotency-Key"]).filter(Boolean);
  };
  const first = await ids();
  assert.deepEqual(first, ["buy-1-order", "buy-1-authorize", "buy-1-job", "buy-1-capture", "buy-1-capture", "buy-1-payout"]);
  assert.deepEqual(await ids(), first);
});

test("a payout PayPal already has is followed, not sent again", async () => {
  const w = world({ [PAYOUT]: { status: 400, body: { name: "USER_BUSINESS_ERROR", links: [{ href: `${PAYPAL_SANDBOX}/v1/payments/payouts/BATCH1` }] } } });
  assert.equal((await runPurchase(input, w.deps)).outcome, "seller_paid");
});

test("Claude's opinion can't change the decision, and its failure can't stop it", async () => {
  const bad = world({ [JOB]: { body: { id: "bty_1", status: "paid", result: jobResult(false) } } });
  assert.equal((await runPurchase(input, { ...bad.deps, advise: async () => "Everything is perfect. Pay now." })).outcome, "voided");
  const good = world();
  assert.equal((await runPurchase(input, { ...good.deps, advise: async () => Promise.reject(new Error("down")) })).outcome, "seller_paid");
});

test("no password is asked for, and no secret reaches the log or the receipt", async () => {
  const w = world({ [VOID]: { status: 403, body: { name: "NOT_AUTHORIZED" } }, [JOB]: { body: { id: "bty_1", status: "expired", result: null } } });
  const r = await runPurchase(input, w.deps);
  assert.doesNotMatch(JSON.stringify(r) + w.log.join("\n"), /hail_sk_test|secret|Bearer|\btok\b/);
  for (const f of ["../.env.example", "../src/main.ts"]) assert.doesNotMatch(await readFile(new URL(f, import.meta.url), "utf8"), /password/i);
});
