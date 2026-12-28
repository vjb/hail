import { randomBytes } from "node:crypto";
import { claudeAdviser } from "./adviser.ts";
import { Hail } from "./hail.ts";
import { realSleep } from "./http.ts";
import { PayPal } from "./paypal.ts";
import { runPurchase } from "./purchase.ts";

// Usage: npm start [-- <purchase-id>]. Give the same ID again to repeat a purchase safely.

const need = (name: string) => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  return v;
};

// INVENTED for this example: there is no such listing, shop, seller or serial number.
const LISTING = {
  item: "used espresso machine",
  priceCents: 12000,
  shop: "Example Espresso Consignment, 123 Main St, Springfield",
  serial: "X1-009871",
};

async function main() {
  const id = process.argv[2] ?? `buy-${randomBytes(5).toString("hex")}`;
  const paypal = new PayPal({ clientId: need("PAYPAL_CLIENT_ID"), clientSecret: need("PAYPAL_CLIENT_SECRET"), fetch, sleep: realSleep, address: process.env.PAYPAL_BASE_URL?.trim() || undefined });
  const hail = new Hail({ address: need("HAIL_BASE_URL"), apiKey: need("HAIL_API_KEY"), fetch, sleep: realSleep });
  const claudeKey = process.env.ANTHROPIC_API_KEY?.trim();

  const stop = new AbortController();
  process.once("SIGINT", () => {
    console.log("Stopping: cancelling the job and releasing the hold. Please wait.");
    stop.abort(new Error("Stopped by the user"));
  });

  console.log(`Purchase ${id}. PayPal sandbox only; the listing and seller are invented.`);
  const receipt = await runPurchase(
    {
      id,
      description: `Example purchase: ${LISTING.item}`,
      amountCents: LISTING.priceCents,
      sellerEmail: need("SELLER_PAYPAL_EMAIL"),
      job: {
        title: `Inspect a ${LISTING.item}`,
        instructions: `Go to ${LISTING.shop}. Photograph the serial number plate, then the front panel while the machine is switched on. Note any damage or leaks.`,
        deliverables: [
          { type: "photo", description: "Serial number plate, readable" },
          { type: "photo", description: "Front panel with the power light on" },
          { type: "text", description: "Any visible damage or leaks" },
        ],
        // The worker never sees `expected`; Hail compares it with the photo.
        acceptance_checklist: ["The serial number is legible", "The machine is visibly switched on", { item: "The serial matches the listing", expected: LISTING.serial }],
        reward_cents: 2500,
        expires_in_minutes: 60,
        location: { address: LISTING.shop },
      },
    },
    { paypal, hail, sleep: realSleep, log: (l) => console.log(l), advise: claudeKey ? claudeAdviser(claudeKey) : undefined, signal: stop.signal },
  );
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.outcome === "void_failed" || receipt.outcome === "needs_attention") process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
