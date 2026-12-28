import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyRecord } from "@/domain/keys/keys";
import { clear, clientIp, hit, isBlocked, LIMITS, resetRateLimits } from "./rate-limit";

let mockHeaders = new Headers();

vi.mock("next/headers", () => ({ headers: async () => mockHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`REDIRECT:${url}`), { redirectUrl: url });
  },
}));
vi.mock("@/db/client", () => ({
  db: () => ({
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
  }),
}));
vi.mock("@/domain/keys/keys", () => ({
  findActiveKey: async (_db: unknown, raw: string) => {
    if (raw === "hail_sk_valid") {
      return {
        key: {
          id: "key_1",
          ownerId: "usr_1",
          name: "valid",
          keyHash: "hash_1",
          prefix: "hail_sk_",
          dailyCapCents: 10_000,
          createdAt: new Date(0),
          lastUsedAt: null,
          revokedAt: null,
        } satisfies ApiKeyRecord,
        revoked: false,
      };
    }
    return { key: null, revoked: false };
  },
}));
vi.mock("@/lib/auth", () => ({
  homeFor: () => "/owner",
  signOut: async () => {},
  signIn: async (email: string, password: string) =>
    email === "owner@example.com" && password === "correct-horse" ? { id: "usr_1", role: "owner" } : null,
}));

const l = { limit: 3, windowMs: 60_000 };

describe("rate limits", () => {
  beforeEach(() => {
    resetRateLimits();
    delete process.env.TRUST_PROXY;
  });
  afterEach(() => {
    delete process.env.TRUST_PROXY;
  });

  it("allows up to the limit in a window, then refuses with a retry time", () => {
    const t = 1_000_000;
    expect(hit("k", l, t).ok).toBe(true);
    expect(hit("k", l, t + 1).ok).toBe(true);
    expect(hit("k", l, t + 2).ok).toBe(true);
    const r = hit("k", l, t + 10_000);
    expect(r).toEqual({ ok: false, retryAfterSec: 50 });
  });

  it("starts a fresh window once the old one has passed", () => {
    const t = 1_000_000;
    for (let i = 0; i < 4; i++) hit("k", l, t);
    expect(hit("k", l, t + 60_000).ok).toBe(true);
  });

  it("keeps keys separate", () => {
    for (let i = 0; i < 3; i++) hit("a", l, 0);
    expect(hit("b", l, 0).ok).toBe(true);
  });

  it("isBlocked checks without counting, and clear forgets a key", () => {
    expect(isBlocked("k", l, 0).blocked).toBe(false);
    for (let i = 0; i < 3; i++) hit("k", l, 0);
    expect(isBlocked("k", l, 1_000)).toEqual({ blocked: true, retryAfterSec: 59 });
    clear("k");
    expect(isBlocked("k", l, 1_000).blocked).toBe(false);
  });

  it("20,000 new keys do not reset a blocked sign-in", () => {
    const t = 1_000_000;
    const victim = "signin-email:owner@example.com";
    for (let i = 0; i < LIMITS.signInPerEmail.limit; i++) {
      expect(hit(victim, LIMITS.signInPerEmail, t).ok).toBe(true);
    }
    expect(isBlocked(victim, LIMITS.signInPerEmail, t + 1).blocked).toBe(true);

    for (let i = 0; i < 20_500; i++) {
      hit(`noise:${i}`, LIMITS.badKeyPerIp, t + 2);
    }

    expect(isBlocked(victim, LIMITS.signInPerEmail, t + 3).blocked).toBe(true);
    expect(hit(victim, LIMITS.signInPerEmail, t + 3).ok).toBe(false);
  });

  it("ignores forwarded IP headers unless TRUST_PROXY=true, returning null when no client IP is known", () => {
    const spoofed = new Headers({
      "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      "x-real-ip": "198.51.100.4",
    });
    expect(clientIp(spoofed)).toBeNull();
    process.env.TRUST_PROXY = "false";
    expect(clientIp(spoofed)).toBeNull();

    process.env.TRUST_PROXY = "true";
    expect(clientIp(spoofed)).toBe("203.0.113.9");
    expect(clientIp(new Headers({ "x-real-ip": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(clientIp(new Headers())).toBeNull();
  });

  it("does not share a single 'unknown' IP bucket across all API keys and sign-ins when TRUST_PROXY is off", async () => {
    const { authenticate } = await import("./api");
    const { signInAction } = await import("@/app/sign-in/actions");

    // 1. With TRUST_PROXY off, 25 bad-key requests must NOT block a valid API key!
    for (let i = 0; i < LIMITS.badKeyPerIp.limit + 5; i++) {
      await expect(authenticate(new Request("http://x/api/v1/bounties", { headers: { Authorization: "Bearer hail_sk_bad" } }))).rejects.toMatchObject({
        code: "unauthorized",
      });
    }
    const validKey = await authenticate(new Request("http://x/api/v1/bounties", { headers: { Authorization: "Bearer hail_sk_valid" } }));
    expect(validKey.id).toBe("key_1");

    // 2. With TRUST_PROXY off, 55 failed sign-ins on random emails must NOT lock out owner@example.com,
    // while per-email limit still blocks brute-forcing owner@example.com itself.
    mockHeaders = new Headers();
    for (let i = 0; i < LIMITS.signInPerIp.limit + 5; i++) {
      const f = new FormData();
      f.set("email", `attacker${i}@example.com`);
      f.set("password", "wrong");
      const res = await signInAction({}, f);
      expect(res.error).toMatch(/don't match/i);
    }
    const legitForm = new FormData();
    legitForm.set("email", "owner@example.com");
    legitForm.set("password", "correct-horse");
    await expect(signInAction({}, legitForm)).rejects.toMatchObject({ redirectUrl: "/owner" });

    // 3. With TRUST_PROXY=true and a real client IP, per-IP bad-key blocking DOES block that IP while sparing another IP.
    process.env.TRUST_PROXY = "true";
    for (let i = 0; i < LIMITS.badKeyPerIp.limit; i++) {
      await expect(
        authenticate(new Request("http://x/api/v1/bounties", { headers: { "x-forwarded-for": "203.0.113.9" } })),
      ).rejects.toMatchObject({ code: "unauthorized" });
    }
    await expect(
      authenticate(
        new Request("http://x/api/v1/bounties", {
          headers: { "x-forwarded-for": "203.0.113.9", Authorization: "Bearer hail_sk_valid" },
        }),
      ),
    ).rejects.toMatchObject({ code: "rate_limited" });

    const otherIpKey = await authenticate(
      new Request("http://x/api/v1/bounties", {
        headers: { "x-forwarded-for": "198.51.100.4", Authorization: "Bearer hail_sk_valid" },
      }),
    );
    expect(otherIpKey.id).toBe("key_1");
  });
});
