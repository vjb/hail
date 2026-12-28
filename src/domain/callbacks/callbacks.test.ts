import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import * as callbacks from "./callbacks";
import { deliverCallbacks, isPrivateAddress, isSafeCallbackUrl } from "./callbacks";

describe("callback address normalisation and SSRF range checks", () => {
  it("normalises IPv4 and IPv6 to bytes and blocks mapped, NAT64, link-local and special ranges", async () => {
    const publicDns = async () => ["93.184.216.34"];

    const blockedIps = [
      // Current IPv4 ranges
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "224.0.0.1",
      "255.255.255.255",
      // Dotted and hex IPv4-mapped IPv6 (Node URL turns [::ffff:127.0.0.1] into ::ffff:7f00:1)
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0a00:0001",
      "::ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:7f00:0001",
      // IPv4-compatible and IPv4-translated
      "::127.0.0.1",
      "::7f00:1",
      "::ffff:0:127.0.0.1",
      // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
      "64:ff9b::127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::93.184.216.34",
      "64:ff9b:1::1",
      // Full fe80::/10 link-local range (fe80..febf), unique-local fc00::/7, loopback, unspecified, multicast
      "fe80::1",
      "fe90::1",
      "fea0::1",
      "febf::ffff",
      "fc00::1",
      "fd12:3456:789a::1",
      "::1",
      "::",
      "ff02::1",
      // 6to4 with private IPv4 and Teredo
      "2002:7f00:0001::1",
      "2002:a9fe:a9fe::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
    ];
    for (const ip of blockedIps) {
      expect(isPrivateAddress(ip), `expected private: ${ip}`).toBe(true);
    }

    const publicIps = [
      "93.184.216.34",
      "1.1.1.1",
      "100.63.255.254",
      "100.128.0.1",
      "172.15.255.254",
      "172.32.0.1",
      "::ffff:93.184.216.34",
      "::ffff:5db8:d822",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2002:5db8:d822::1",
    ];
    for (const ip of publicIps) {
      expect(isPrivateAddress(ip), `expected public: ${ip}`).toBe(false);
    }

    // URL literal bypasses that Node normalises to hex, plus trailing-dot internal hosts
    for (const badUrl of [
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[febf::1]/hook",
      "https://localhost./hook",
      "https://metadata.internal./hook",
    ]) {
      expect(await isSafeCallbackUrl(badUrl, publicDns), badUrl).toBe(false);
    }
    expect(await isSafeCallbackUrl("https://agent.example.com./hook", publicDns)).toBe(true);
    expect(await isSafeCallbackUrl("https://agent.example.com./hook", async () => ["127.0.0.1"])).toBe(false);
    expect(await isSafeCallbackUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/hook", publicDns)).toBe(true);
  });

  it("resolves DNS once and pins the checked IP addresses when sending", async () => {
    let dnsCalls = 0;
    const rebindingDns = async () => {
      dnsCalls++;
      // First lookup returns a public IP; a second lookup would rebind to loopback.
      return dnsCalls === 1 ? ["93.184.216.34"] : ["127.0.0.1"];
    };

    const row = {
      id: 1,
      bountyId: "bty_1",
      event: "bounty.status_changed",
      status: "open",
      url: "https://agent.example.com/hook",
      payload: { event: "bounty.status_changed" },
      attempts: 0,
      lastStatus: null,
      nextAttemptAt: new Date(0),
      deliveredAt: null,
      createdAt: new Date(0),
    };
    const updates: Array<Record<string, unknown>> = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [row],
            }),
          }),
        }),
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          updates.push(v);
          return { where: async () => {} };
        },
      }),
    } as unknown as DB;

    const seenPinned: Array<string[] | undefined> = [];
    const res = await deliverCallbacks(fakeDb, {
      now: new Date(1000),
      resolve: rebindingDns,
      send: (async (_url: string, _body: string, pinned?: string[]) => {
        seenPinned.push(pinned);
        return 204;
      }) as Parameters<typeof deliverCallbacks>[1] extends { send?: infer S } ? S : never,
    });

    expect(dnsCalls).toBe(1);
    expect(res).toEqual({ due: 1, delivered: 1 });
    expect(seenPinned).toEqual([["93.184.216.34"]]);

    // Also verify the pinned HTTPS sender connects strictly to the pinned IP and keeps TLS servername.
    const postPinned = (callbacks as Record<string, unknown>).postPinnedHttps as
      | ((
          url: string,
          body: string,
          pinned: string[],
          reqImpl?: (url: URL, opts: RequestOptions & { servername?: string }, cb: (res: IncomingMessage) => void) => ClientRequest,
        ) => Promise<number>)
      | undefined;
    expect(typeof postPinned).toBe("function");

    let capturedHost = "";
    let capturedServername = "";
    let lookedUp: unknown = null;
    const status = await postPinned!(
      "https://agent.example.com:8443/hook?x=1",
      '{"ok":true}',
      ["93.184.216.34"],
      (url, opts, cb) => {
        capturedHost = String((opts.headers as Record<string, string>)?.Host ?? url.host);
        capturedServername = opts.servername ?? "";
        opts.lookup?.("agent.example.com", { all: true }, (_err, address) => {
          lookedUp = address;
        });
        const req = new EventEmitter() as ClientRequest;
        req.write = () => true;
        req.end = () => {
          const fakeRes = new EventEmitter() as IncomingMessage;
          fakeRes.statusCode = 202;
          fakeRes.resume = () => fakeRes;
          cb(fakeRes);
          fakeRes.emit("end");
          return req;
        };
        req.destroy = () => req;
        return req;
      },
    );
    expect(status).toBe(202);
    expect(capturedHost).toBe("agent.example.com:8443");
    expect(capturedServername).toBe("agent.example.com");
    expect(lookedUp).toEqual([{ address: "93.184.216.34", family: 4 }]);

    await expect(postPinned!("https://agent.example.com/hook", "{}", ["127.0.0.1"])).rejects.toThrow();
    await expect(postPinned!("https://agent.example.com/hook", "{}", [])).rejects.toThrow();
  });

  it("settles immediately on the status line without waiting for a never-ending body, and enforces a total request time limit", async () => {
    // 1. Server sends status 200 headers immediately, then keeps streaming body chunks forever without 'end'.
    let resDestroyed = false;
    let trickleTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const status = await Promise.race([
        callbacks.postPinnedHttps(
          "https://agent.example.com/hook",
          '{"event":"test"}',
          ["93.184.216.34"],
          (_url, _opts, cb) => {
            const req = new EventEmitter() as ClientRequest;
            req.write = () => true;
            req.end = () => {
              const fakeRes = new EventEmitter() as IncomingMessage;
              fakeRes.statusCode = 200;
              fakeRes.resume = () => fakeRes;
              fakeRes.destroy = () => {
                resDestroyed = true;
                if (trickleTimer) clearInterval(trickleTimer);
                return fakeRes;
              };
              cb(fakeRes);
              trickleTimer = setInterval(() => fakeRes.emit("data", Buffer.from("x")), 10);
              return req;
            };
            req.destroy = () => req;
            return req;
          },
        ),
        new Promise<number>((_, reject) => setTimeout(() => reject(new Error("hung waiting for response body")), 120)),
      ]);
      expect(status).toBe(200);
      expect(resDestroyed).toBe(true);
    } finally {
      if (trickleTimer) clearInterval(trickleTimer);
    }

    // 2. Server never sends a status line (trickling socket activity without socket silence): total deadline still aborts.
    let reqDestroyed = false;
    const postWithTimeout = callbacks.postPinnedHttps as (
      rawUrl: string,
      body: string,
      pinnedAddresses: string[],
      requestImpl?: Parameters<typeof callbacks.postPinnedHttps>[3],
      timeoutMs?: number,
    ) => Promise<number>;
    await expect(
      Promise.race([
        postWithTimeout(
          "https://agent.example.com/hook",
          '{"event":"test"}',
          ["93.184.216.34"],
          () => {
            const req = new EventEmitter() as ClientRequest;
            req.write = () => true;
            req.end = () => req;
            req.destroy = (err?: Error) => {
              reqDestroyed = true;
              if (err) req.emit("error", err);
              return req;
            };
            return req;
          },
          40,
        ),
        new Promise<number>((resolve) => setTimeout(() => resolve(-999), 200)),
      ]),
    ).rejects.toThrow(/timed out/i);
    expect(reqDestroyed).toBe(true);
  });
});
