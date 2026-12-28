import { requestJson, ServiceError, type FetchLike, type Sleep } from "./http.ts";

// The PayPal calls this example needs. Sandbox only: the address is checked, not just defaulted.

export const PAYPAL_SANDBOX = "https://api-m.sandbox.paypal.com";

export function assertSandbox(address: string) {
  if (new URL(address).origin !== PAYPAL_SANDBOX) throw new Error(`Refusing ${address}: this example only talks to ${PAYPAL_SANDBOX}.`);
}

export const dollars = (cents: number) => (cents / 100).toFixed(2);

export type Authorization = { id: string; status: string; amount?: { value: string } };
export type Order = { id: string; status: string; links?: Array<{ rel: string; href: string }>; purchase_units?: Array<{ payments?: { authorizations?: Authorization[] } }> };
export type Capture = { id: string; status: string; amount?: { currency_code: string; value: string } };
export type PayoutItem = { payout_item_id: string; transaction_status?: string };
export type PayoutBatch = { batch_header: { payout_batch_id: string; batch_status: string }; items?: PayoutItem[] };

export const authorizationOf = (o: Order) => o.purchase_units?.[0]?.payments?.authorizations?.[0];

export class PayPal {
  #auth: string;
  #fetch: FetchLike;
  #sleep: Sleep;
  #token: { value: string; expiresAt: number } | null = null;

  constructor(opts: { clientId: string; clientSecret: string; fetch: FetchLike; sleep: Sleep; address?: string }) {
    assertSandbox(opts.address ?? PAYPAL_SANDBOX);
    this.#auth = "Basic " + Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
    this.#fetch = opts.fetch;
    this.#sleep = opts.sleep;
  }

  async #accessToken() {
    if (this.#token && Date.now() < this.#token.expiresAt) return this.#token.value;
    const t = await requestJson<{ access_token: string; expires_in: number }>({
      fetch: this.#fetch,
      sleep: this.#sleep,
      url: `${PAYPAL_SANDBOX}/v1/oauth2/token`,
      what: "PayPal sign-in",
      init: { method: "POST", headers: { Authorization: this.#auth, "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" },
    });
    this.#token = { value: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 };
    return t.access_token;
  }

  async #call<T>(what: string, method: "GET" | "POST", path: string, requestId?: string, body?: unknown): Promise<T> {
    const token = await this.#accessToken();
    return requestJson<T>({
      fetch: this.#fetch,
      sleep: this.#sleep,
      url: `${PAYPAL_SANDBOX}${path}`,
      what,
      init: {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Prefer: "return=representation", ...(requestId ? { "PayPal-Request-Id": requestId } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    });
  }

  createOrder(requestId: string, amountCents: number, description: string) {
    return this.#call<Order>("Creating the PayPal order", "POST", "/v2/checkout/orders", requestId, {
      intent: "AUTHORIZE",
      purchase_units: [{ description, amount: { currency_code: "USD", value: dollars(amountCents) } }],
      payment_source: { paypal: { experience_context: { return_url: "https://example.com/return", cancel_url: "https://example.com/cancel", shipping_preference: "NO_SHIPPING" } } },
    });
  }

  getOrder(id: string) {
    return this.#call<Order>("Reading the PayPal order", "GET", `/v2/checkout/orders/${encodeURIComponent(id)}`);
  }

  authorize(requestId: string, orderId: string) {
    return this.#call<Order>("Placing the hold", "POST", `/v2/checkout/orders/${encodeURIComponent(orderId)}/authorize`, requestId, {});
  }

  capture(requestId: string, authorizationId: string, amountCents: number) {
    return this.#call<Capture>("Capturing the hold", "POST", `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/capture`, requestId, {
      amount: { currency_code: "USD", value: dollars(amountCents) },
      final_capture: true,
    });
  }

  getCapture(id: string) {
    return this.#call<Capture>("Reading the capture", "GET", `/v2/payments/captures/${encodeURIComponent(id)}`);
  }

  async void(requestId: string, authorizationId: string) {
    await this.#call("Voiding the hold", "POST", `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/void`, requestId, {});
  }

  refund(requestId: string, captureId: string, amountCents: number) {
    return this.#call<{ id: string; status: string }>("Refunding the buyer", "POST", `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, requestId, {
      amount: { currency_code: "USD", value: dollars(amountCents) },
    });
  }

  /** Sends one payout and returns its batch ID. PayPal refuses a repeated batch ID; that means it was already sent. */
  async payout(batchId: string, sellerEmail: string, amountCents: number, note: string): Promise<string> {
    try {
      const b = await this.#call<PayoutBatch>("Paying the seller", "POST", "/v1/payments/payouts", batchId, {
        sender_batch_header: { sender_batch_id: batchId, email_subject: "Payment for your item (PayPal sandbox)" },
        items: [{ recipient_type: "EMAIL", receiver: sellerEmail, sender_item_id: batchId, note, amount: { currency: "USD", value: dollars(amountCents) } }],
      });
      return b.batch_header.payout_batch_id;
    } catch (e) {
      const body = e instanceof ServiceError ? (e.body as { name?: string; links?: Array<{ href: string }> } | undefined) : undefined;
      if (body?.name !== "USER_BUSINESS_ERROR") throw e;
      const earlier = (body.links ?? []).map((l) => /\/v1\/payments\/payouts\/([A-Z0-9]+)/.exec(l.href)?.[1]).find(Boolean);
      if (earlier) return earlier;
      // PayPal may already hold this payout, but won't say where. Treat it as unknown, never as failed.
      throw new ServiceError("PayPal refused the payout and did not say whether an earlier one exists", 0, body);
    }
  }

  getPayout(batchId: string) {
    return this.#call<PayoutBatch>("Reading the payout", "GET", `/v1/payments/payouts/${encodeURIComponent(batchId)}`);
  }

  /** Takes back a payout nobody has claimed. */
  cancelUnclaimed(itemId: string) {
    return this.#call<PayoutItem>("Cancelling the unclaimed payout", "POST", `/v1/payments/payouts-item/${encodeURIComponent(itemId)}/cancel`);
  }
}
