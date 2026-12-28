import { runPurchase } from "./src/purchase.ts";
import { jobResult, payoutItem, world, type Routes } from "./test/fakes.ts";

// Offline demo: the real buyer code (src/purchase.ts) against FAKE PayPal and Hail servers.
// No keys, no network, no money. Run it with: node demo.ts

const JOB = "GET /api/v1/bounties/bty_1";
const SCENES: Array<[title: string, routes: Routes]> = [
  ["The serial matches", {}],
  ["The serial doesn't match", { [JOB]: { body: { id: "bty_1", status: "paid", result: jobResult(false) } } }],
  ["Nobody takes the job", { [JOB]: { body: { id: "bty_1", status: "open", result: null } } }],
  ["The item is fine, but the seller's payout fails", { "GET /v1/payments/payouts/BATCH1": payoutItem("FAILED") }],
  [
    "Nobody takes the job, and PayPal won't release the hold",
    { [JOB]: { body: { id: "bty_1", status: "expired", result: null } }, "POST /v2/payments/authorizations/AUTH1/void": { status: 403, body: { name: "NOT_AUTHORIZED" } } },
  ],
];

console.log("Offline demo. PayPal, Hail, the item and the seller are all fake; the buyer's code is real.");
for (const [title, routes] of SCENES) {
  const { deps } = world(routes);
  console.log(`\n${title}`);
  const receipt = await runPurchase(
    {
      id: "demo-1",
      description: "Example purchase",
      amountCents: 12000,
      sellerEmail: "seller@example.com",
      job: {
        title: "Inspect a used espresso machine",
        instructions: "Photograph the serial plate.",
        deliverables: [{ type: "photo", description: "Serial plate" }],
        acceptance_checklist: [{ item: "The serial matches", expected: "X1-009871" }],
        reward_cents: 2500,
        expires_in_minutes: 60,
      },
    },
    { ...deps, log: (line) => console.log(`  ${line.startsWith("Approve") ? "The fake buyer approves the hold." : line}`) },
  );
  console.log(`  => ${receipt.outcome}: ${receipt.reason}`);
}
