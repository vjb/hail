import { desc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb, db } from "@/db/client";
import { bounties, bountyEvents, payouts, users } from "@/db/schema";
import { createBounty } from "@/domain/bounty/service";
import { createApiKey } from "@/domain/keys/keys";
import { creditTopup, getBalances, ownerLedgerSum } from "@/domain/ledger/ledger";
import { verifySubmission } from "@/domain/verify/verify";
import { ingestVerifiedEvent } from "@/domain/webhooks/process";
import { claimBounty, submitProof } from "@/domain/work/work";
import { setPayPalFetch } from "@/integrations/paypal/client";
import { makeUser, snapProof, uniquePhoto } from "../../../tests/helpers";
import { pollPayouts, retryPayout } from "./payouts";

// PayPal and the model are fakes here: this proves what Hail does with PayPal's answers, not PayPal.

afterAll(() => closeDb());

type Sent = { batchId: string; senderBatchId: string; senderItemId: string; receiver: string; status: string };
let sent: Sent[] = [];
let nextStatus = "SUCCESS";
let down = false;
let refuse: { status: number; name: string } | null = null;

beforeEach(() => {
  sent = [];
  nextStatus = "SUCCESS";
  down = false;
  refuse = null;
  setPayPalFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "t", expires_in: 3600, scope: "payouts" });
    if (down) return Response.json({ name: "INTERNAL_SERVICE_ERROR", message: "down" }, { status: 422 });
    if (url.endsWith("/v1/payments/payouts") && init?.method === "POST") {
      if (refuse) return Response.json({ name: refuse.name, message: "refused" }, { status: refuse.status });
      const body = JSON.parse(String(init.body));
      const p: Sent = { batchId: `BATCH${sent.length + 1}`, senderBatchId: body.sender_batch_header.sender_batch_id, senderItemId: body.items[0].sender_item_id, receiver: body.items[0].receiver, status: nextStatus };
      sent.push(p);
      return Response.json({ batch_header: { payout_batch_id: p.batchId, batch_status: "PENDING", sender_batch_header: { sender_batch_id: p.senderBatchId } } }, { status: 201 });
    }
    const p = sent.find((x) => url.endsWith(`/${x.batchId}`));
    if (!p) return Response.json({}, { status: 404 });
    return Response.json({
      batch_header: { payout_batch_id: p.batchId, batch_status: "SUCCESS", sender_batch_header: { sender_batch_id: p.senderBatchId } },
      items: [{ payout_item_id: `ITEM-${p.batchId}`, transaction_status: p.status, payout_item: { sender_item_id: p.senderItemId, receiver: p.receiver } }],
    });
  });
});

/** A $20 task whose proof was accepted and whose payout has been sent, from a $100 balance. */
async function paying(payoutStatus: string, expected = "paying") {
  nextStatus = payoutStatus;
  const ownerId = await makeUser("owner");
  await db().transaction((t) => creditTopup(t, ownerId, 10000, "CAP-" + ownerId));
  const key = await createApiKey(db(), { ownerId, name: "t", dailyCapCents: 100000 });
  const b = await createBounty(db(), { ownerId, apiKeyId: key.id, dailyCapCents: 100000, actor: "agent:t" }, {
    title: "Photograph a sign",
    instructions: "Photograph the sign.",
    deliverables: [{ type: "photo", description: "Sign" }],
    acceptanceChecklist: ["Store name visible"],
    checklistExpected: ["Corner Deli"],
    rewardCents: 2000,
    expiresInMinutes: 120,
    spots: 1,
  });
  const workerId = await makeUser("worker", { paypalEmail: "old@example.com" });
  const { claimId } = await claimBounty(db(), workerId, b.id);
  await snapProof(db(), workerId, claimId, 0, await uniquePhoto(400, 300));
  const { submissionId } = await submitProof(db(), workerId, claimId, {});
  await verifySubmission(db(), submissionId);
  expect(await status(b.id)).toBe(expected);
  return { ownerId, workerId, bountyId: b.id };
}

const status = async (id: string) => (await db().select().from(bounties).where(eq(bounties.id, id)))[0].status;
const payout = async (bountyId: string) => (await db().select().from(payouts).where(eq(payouts.bountyId, bountyId)))[0];
const HELD = { availableCents: 8000, heldCents: 2000 };
const PAID = { availableCents: 8000, heldCents: 0 };

async function expectMoney(ownerId: string, balances: typeof HELD) {
  expect(await getBalances(db(), ownerId)).toEqual(balances);
  expect(await ownerLedgerSum(db(), ownerId)).toBe(0);
}

let eventNo = 0;
const itemEvent = (type: string, p: Sent, transactionStatus: string) => ({
  id: `WH-${p.senderBatchId}-${++eventNo}`,
  event_type: `PAYMENT.PAYOUTS-ITEM.${type}`,
  resource: { payout_item_id: `ITEM-${p.batchId}`, transaction_status: transactionStatus, payout_item: { sender_item_id: p.senderItemId } },
});

describe("a payout that doesn't reach the worker", () => {
  it.each([
    ["FAILED", "failed"],
    ["RETURNED", "returned"],
    ["BLOCKED", "blocked"],
    ["REFUNDED", "returned"],
    ["REVERSED", "returned"],
  ])("%s ends in payout_failed, with the money still held", async (paypalStatus, rowStatus) => {
    const { ownerId, bountyId } = await paying(paypalStatus);
    await pollPayouts(db(), bountyId);
    expect(await status(bountyId)).toBe("payout_failed");
    expect((await payout(bountyId)).status).toBe(rowStatus);
    await expectMoney(ownerId, HELD);
    const [last] = await db().select().from(bountyEvents).where(eq(bountyEvents.bountyId, bountyId)).orderBy(desc(bountyEvents.id)).limit(1);
    expect(last.detail.rationale).toMatch(/still set aside/);
  });

  it("the webhook does the same as polling, and repeats change nothing", async () => {
    const { ownerId, bountyId } = await paying("PENDING");
    expect(await ingestVerifiedEvent(db(), itemEvent("FAILED", sent[0], "FAILED"))).toBe("processed");
    expect(await ingestVerifiedEvent(db(), itemEvent("FAILED", sent[0], "FAILED"))).toBe("processed");
    expect(await status(bountyId)).toBe("payout_failed");
    await expectMoney(ownerId, HELD);
  });

  it("unclaimed stays in flight and keeps being checked, until it is claimed", async () => {
    const { ownerId, bountyId } = await paying("UNCLAIMED");
    await pollPayouts(db(), bountyId);
    expect(await status(bountyId)).toBe("paying");
    expect((await payout(bountyId)).status).toBe("unclaimed");
    await expectMoney(ownerId, HELD);
    sent[0].status = "SUCCESS";
    await pollPayouts(db(), bountyId);
    expect(await status(bountyId)).toBe("paid");
    await expectMoney(ownerId, PAID);
  });

  it("unclaimed, then returned by PayPal, ends in payout_failed", async () => {
    const { ownerId, bountyId } = await paying("UNCLAIMED");
    await pollPayouts(db(), bountyId);
    sent[0].status = "RETURNED";
    await pollPayouts(db(), bountyId);
    expect(await status(bountyId)).toBe("payout_failed");
    await expectMoney(ownerId, HELD);
  });

  it("a success PayPal reports late still pays, once", async () => {
    const { ownerId, bountyId } = await paying("FAILED");
    await pollPayouts(db(), bountyId);
    await ingestVerifiedEvent(db(), itemEvent("SUCCEEDED", sent[0], "SUCCESS"));
    await ingestVerifiedEvent(db(), itemEvent("SUCCEEDED", sent[0], "SUCCESS"));
    expect(await status(bountyId)).toBe("paid");
    await expectMoney(ownerId, PAID);
  });
});

describe("PayPal doesn't take the payout at all", () => {
  it.each([
    [400, "VALIDATION_ERROR"],
    [422, "UNPROCESSABLE_ENTITY"],
  ])("a refusal (%i %s) ends in payout_failed, isn't repeated by the sweeper, and can be sent again", async (httpStatus, name) => {
    refuse = { status: httpStatus, name };
    const { ownerId, bountyId } = await paying("SUCCESS", "payout_failed");
    expect((await payout(bountyId)).lastError).toMatch(name);
    await expectMoney(ownerId, HELD);
    refuse = null;
    await pollPayouts(db(), bountyId);
    expect(sent).toHaveLength(0);
    await retryPayout(db(), ownerId, bountyId);
    await pollPayouts(db(), bountyId);
    expect(sent).toHaveLength(1);
    expect(await status(bountyId)).toBe("paid");
    await expectMoney(ownerId, PAID);
  });

  it.each([
    [503, "SERVICE_UNAVAILABLE"],
    [422, "INSUFFICIENT_FUNDS"],
  ])("trouble that can pass (%i %s) keeps the payout waiting, under the same ID", async (httpStatus, name) => {
    refuse = { status: httpStatus, name };
    const { ownerId, bountyId } = await paying("SUCCESS");
    expect((await payout(bountyId)).status).toBe("pending");
    await expectMoney(ownerId, HELD);
    refuse = null;
    await pollPayouts(db(), bountyId); // sends it
    await pollPayouts(db(), bountyId); // hears that it arrived
    expect(sent.map((s) => s.senderBatchId)).toEqual([`payout_${bountyId}`]);
    expect(await status(bountyId)).toBe("paid");
  });
});

describe("the owner sends it again", () => {
  it("to the worker's current address, under a new ID; news about the old attempt is ignored", async () => {
    const { ownerId, workerId, bountyId } = await paying("FAILED");
    await pollPayouts(db(), bountyId);
    await db().update(users).set({ paypalEmail: "new@example.com" }).where(eq(users.id, workerId));
    nextStatus = "PENDING";
    await retryPayout(db(), ownerId, bountyId);
    expect(await status(bountyId)).toBe("paying");
    expect(sent.map((s) => [s.senderBatchId, s.receiver])).toEqual([
      [`payout_${bountyId}`, "old@example.com"],
      [`payout_${bountyId}_r2`, "new@example.com"],
    ]);
    expect(await ingestVerifiedEvent(db(), itemEvent("FAILED", sent[0], "FAILED"))).toBe("ignored");
    expect(await status(bountyId)).toBe("paying");
    sent[1].status = "SUCCESS";
    await pollPayouts(db(), bountyId);
    expect(await status(bountyId)).toBe("paid");
    await expectMoney(ownerId, PAID);
  });

  it("sends nothing if PayPal now says the first one arrived", async () => {
    const { ownerId, bountyId } = await paying("FAILED");
    await pollPayouts(db(), bountyId);
    sent[0].status = "SUCCESS";
    await retryPayout(db(), ownerId, bountyId);
    expect(sent).toHaveLength(1);
    expect(await status(bountyId)).toBe("paid");
    await expectMoney(ownerId, PAID);
  });

  it("sends nothing if PayPal can't be asked about the first one", async () => {
    const { ownerId, bountyId } = await paying("FAILED");
    await pollPayouts(db(), bountyId);
    down = true;
    await expect(retryPayout(db(), ownerId, bountyId)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect(await status(bountyId)).toBe("payout_failed");
  });

  it("only the task's owner can, only after a failure, and two clicks send it once", async () => {
    const { ownerId, bountyId } = await paying("FAILED");
    await expect(retryPayout(db(), ownerId, bountyId)).rejects.toMatchObject({ code: "invalid_state" });
    await pollPayouts(db(), bountyId);
    await expect(retryPayout(db(), await makeUser("owner"), bountyId)).rejects.toMatchObject({ code: "forbidden" });
    nextStatus = "PENDING";
    const clicks = await Promise.allSettled([retryPayout(db(), ownerId, bountyId), retryPayout(db(), ownerId, bountyId)]);
    expect(clicks.filter((c) => c.status === "fulfilled")).toHaveLength(1);
    expect(sent).toHaveLength(2);
  });
});
