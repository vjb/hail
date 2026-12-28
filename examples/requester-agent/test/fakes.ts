import { Hail } from "../src/hail.ts";
import type { FetchLike } from "../src/http.ts";
import { PayPal } from "../src/paypal.ts";
import type { Deps } from "../src/purchase.ts";

// FAKE PayPal and Hail, with a fake clock, shared by the tests and demo.ts. Nothing here goes online.

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- request bodies differ per route
type Call = { method: string; url: string; headers: Record<string, string>; body: any };
type Answer = { status?: number; body?: unknown } | "no answer";
export type Routes = Record<string, Answer | ((n: number, call: Call) => Answer)>;

export const HAIL = "https://hail.example.com";
export const auth = (status = "CREATED") => ({ purchase_units: [{ payments: { authorizations: [{ id: "AUTH1", status }] } }] });
export const jobResult = (met: boolean) => ({ checklist_met: met, summary: "s", checklist: [{ item: "The serial matches", passed: met, reason: "r" }], certificate_url: `${HAIL}/proof/x` });

/** Everything goes well unless a test overrides a route. */
const HAPPY: Routes = {
  "POST /v1/oauth2/token": { body: { access_token: "tok", expires_in: 3600 } },
  "POST /v2/checkout/orders": { body: { id: "ORDER1", status: "PAYER_ACTION_REQUIRED", links: [{ rel: "payer-action", href: "https://www.sandbox.paypal.com/checkoutnow?token=ORDER1" }] } },
  "GET /v2/checkout/orders/ORDER1": { body: { id: "ORDER1", status: "APPROVED" } },
  "POST /v2/checkout/orders/ORDER1/authorize": { body: { id: "ORDER1", status: "COMPLETED", ...auth() } },
  "POST /api/v1/bounties": { status: 201, body: { id: "bty_1", status: "open", result: null } },
  "GET /api/v1/bounties/bty_1": { body: { id: "bty_1", status: "paid", result: jobResult(true) } },
  "POST /api/v1/bounties/bty_1/cancel": { body: { id: "bty_1", status: "cancelled", result: null } },
  "POST /v2/payments/authorizations/AUTH1/void": { status: 204 },
  "POST /v2/payments/authorizations/AUTH1/capture": { status: 201, body: { id: "CAP1", status: "COMPLETED" } },
  "GET /v2/payments/captures/CAP1": { body: { id: "CAP1", status: "COMPLETED" } },
  "POST /v2/payments/captures/CAP1/refund": { status: 201, body: { id: "REF1", status: "COMPLETED" } },
  "POST /v1/payments/payouts": { status: 201, body: { batch_header: { payout_batch_id: "BATCH1", batch_status: "PENDING" } } },
  "GET /v1/payments/payouts/BATCH1": { body: { batch_header: { payout_batch_id: "BATCH1", batch_status: "SUCCESS" }, items: [{ payout_item_id: "ITEM1", transaction_status: "SUCCESS" }] } },
};
export const payoutItem = (status: string): Answer => ({ body: { batch_header: { payout_batch_id: "BATCH1", batch_status: "SUCCESS" }, items: [{ payout_item_id: "ITEM1", transaction_status: status }] } });

export function world(overrides: Routes = {}) {
  const routes = { ...HAPPY, ...overrides };
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const id = `${init?.method} ${u.pathname}`;
    const raw = init?.body as string | undefined;
    const call = { method: init!.method!, url, headers: init?.headers as Record<string, string>, body: raw?.startsWith("{") ? JSON.parse(raw) : raw };
    calls.push(call);
    const route = routes[id];
    if (!route) throw new Error(`The fake has no route for ${id}`);
    counts[id] = (counts[id] ?? 0) + 1;
    const a = typeof route === "function" ? route(counts[id], call) : route;
    if (a === "no answer") throw new TypeError("fetch failed");
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status ?? 200 });
  };
  let clock = 0;
  const log: string[] = [];
  const sleep = async (ms: number) => void (clock += ms);
  const deps: Deps = {
    paypal: new PayPal({ clientId: "id", clientSecret: "secret", fetch, sleep }),
    hail: new Hail({ address: HAIL, apiKey: "hail_sk_test", fetch, sleep }),
    sleep,
    now: () => clock,
    log: (l) => log.push(l),
  };
  const made = (id: string) => calls.filter((c) => `${c.method} ${new URL(c.url).pathname}` === id);
  return { deps, calls, log, made };
}
