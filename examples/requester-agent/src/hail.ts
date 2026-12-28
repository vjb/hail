import { requestJson, type FetchLike, type Sleep } from "./http.ts";

// The Hail REST calls this example needs (docs/public/api.md in the main project).

export type Job = {
  id: string;
  status: string;
  screening: { decision: string; rationale: string } | null;
  result: { checklist_met: boolean; summary: string | null; checklist: Array<{ item: string; passed: boolean | null; reason: string }>; certificate_url: string } | null;
};

export type NewJob = {
  title: string;
  instructions: string;
  deliverables: Array<{ type: "photo" | "text"; description: string }>;
  acceptance_checklist: Array<string | { item: string; expected: string }>;
  reward_cents: number;
  expires_in_minutes: number;
  location?: { address: string };
};

export class Hail {
  #origin: string;
  #key: string;
  #fetch: FetchLike;
  #sleep: Sleep;

  constructor(opts: { address: string; apiKey: string; fetch: FetchLike; sleep: Sleep }) {
    const u = new URL(opts.address);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !local) throw new Error("HAIL_BASE_URL must use https (http is only allowed for localhost).");
    this.#origin = u.origin;
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#sleep = opts.sleep;
  }

  /** The only place the API key is used. Any address outside Hail's own origin is refused. */
  async request<T>(what: string, method: "GET" | "POST", address: string, idempotencyKey?: string, body?: unknown): Promise<T> {
    const url = new URL(address, this.#origin);
    if (url.origin !== this.#origin) throw new Error(`Refusing to send the Hail key to ${url.origin}.`);
    return requestJson<T>({
      fetch: this.#fetch,
      sleep: this.#sleep,
      url: url.href,
      what,
      init: {
        method,
        headers: { Authorization: `Bearer ${this.#key}`, "Content-Type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    });
  }

  post(idempotencyKey: string, job: NewJob) {
    return this.request<Job>("Posting the job", "POST", "/api/v1/bounties", idempotencyKey, job);
  }

  get(id: string) {
    return this.request<Job>("Reading the job", "GET", `/api/v1/bounties/${encodeURIComponent(id)}`);
  }

  cancel(id: string, idempotencyKey: string) {
    return this.request<Job>("Cancelling the job", "POST", `/api/v1/bounties/${encodeURIComponent(id)}/cancel`, idempotencyKey);
  }
}
