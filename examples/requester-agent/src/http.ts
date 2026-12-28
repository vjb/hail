// Shared request helper. Only calls that are safe to repeat go through the retry loop: every POST
// carries a fixed request ID, so a repeat returns the first result instead of acting twice.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The service answered and said no. `status` 0 means there was no usable answer at all. */
export class ServiceError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.body = body;
  }

  /** True when the request may have taken effect even though we saw an error. */
  get uncertain() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function requestJson<T>(opts: { fetch: FetchLike; sleep: Sleep; url: string; init: RequestInit; what: string; tries?: number }): Promise<T> {
  const tries = opts.tries ?? 3;
  for (let attempt = 1; ; attempt++) {
    let error: ServiceError;
    try {
      // Never follow a redirect: it could carry credentials to another host.
      const res = await opts.fetch(opts.url, { ...opts.init, redirect: "error", signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      let body: unknown = {};
      let readable = true;
      try {
        if (text) body = JSON.parse(text);
      } catch {
        readable = false;
      }
      if (res.ok && readable) return body as T;
      const b = body as { name?: string; message?: string; error?: { code?: string; message?: string } };
      const detail = b.error?.message ?? b.error?.code ?? b.name ?? b.message ?? "";
      error = new ServiceError(`${opts.what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`, res.ok ? 0 : res.status, body);
    } catch (e) {
      error = new ServiceError(`${opts.what} got no answer: ${messageOf(e)}`, 0);
    }
    if (!error.uncertain || attempt >= tries) throw error;
    await opts.sleep(1000 * 2 ** (attempt - 1));
  }
}
