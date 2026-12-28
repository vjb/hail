import { lookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { and, asc, eq, isNull, lte } from "drizzle-orm";
import type { DB } from "@/db/client";
import { callbackDeliveries } from "@/db/schema";

// Outbound callbacks to agents (docs/public/api.md "Callbacks"). Events are queued by transition()
// in the same transaction as the status change, then delivered here with retries and backoff.
// Agent-supplied URLs are untrusted: addresses are normalised to raw bytes, checked against
// non-public ranges, and pinned on the outbound HTTPS socket so DNS cannot rebind between check and send.

const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;

function parseIPv4Bytes(ip: string): Uint8Array | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return new Uint8Array(parts);
}

function parseIPv6Bytes(raw: string): Uint8Array | null {
  const ip = raw.replace(/^\[|\]$/g, "");
  if (ip.includes("%") || isIP(ip) !== 6) return null;

  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4Bytes(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const zeros = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if ((halves.length === 2 && zeros < 1) || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
  if (groups.length !== 8) return null;

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const word = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(word) || word < 0 || word > 0xffff) return null;
    out[i * 2] = (word >> 8) & 0xff;
    out[i * 2 + 1] = word & 0xff;
  }
  return out;
}

function isPrivateIPv4Bytes(b: Uint8Array): boolean {
  const [a, c, d] = [b[0], b[1], b[2]];
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && (c & 0xc0) === 64) ||
    a === 127 ||
    (a === 169 && c === 254) ||
    (a === 172 && (c & 0xf0) === 16) ||
    (a === 192 && c === 0 && d === 0) ||
    (a === 192 && c === 88 && d === 99) ||
    (a === 192 && c === 168) ||
    (a === 198 && (c & 0xfe) === 18) ||
    a >= 224
  );
}

function isZeroPrefix(b: Uint8Array, length: number): boolean {
  for (let i = 0; i < length; i++) if (b[i] !== 0) return false;
  return true;
}

function isPrivateIPv6Bytes(b: Uint8Array): boolean {
  // IPv4-mapped ::ffff:0:0/96 (covers both dotted ::ffff:127.0.0.1 and hex ::ffff:7f00:1).
  if (isZeroPrefix(b, 10) && b[10] === 0xff && b[11] === 0xff) {
    return isPrivateIPv4Bytes(b.subarray(12, 16));
  }
  // Outside IANA Global Unicast 2000::/3 — blocks ::, ::1, ::/96, ::ffff:0:0:0/96,
  // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48), fc00::/7, fe80::/10 (fe80..febf), fec0::/10, ff00::/8.
  if ((b[0] & 0xe0) !== 0x20) return true;
  // Special non-global allocations inside 2000::/3: Teredo, benchmarking, documentation, and 6to4.
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) return true;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIPv4Bytes(b.subarray(2, 6));
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const v4 = parseIPv4Bytes(ip);
  if (v4) return isPrivateIPv4Bytes(v4);
  const v6 = parseIPv6Bytes(ip);
  if (v6) return isPrivateIPv6Bytes(v6);
  return true;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

async function resolvePublicCallback(
  raw: string,
  resolve: (host: string) => Promise<string[]> = defaultResolve,
): Promise<{ url: URL; addresses: string[] } | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const bare = host.replace(/\.+$/, "");
  if (!bare || bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".internal") || bare.endsWith(".local")) {
    return null;
  }
  if (isIP(host)) {
    return !isPrivateAddress(host) ? { url, addresses: [host] } : null;
  }
  try {
    const addrs = await resolve(host);
    return addrs.length > 0 && addrs.every((a) => !isPrivateAddress(a)) ? { url, addresses: addrs } : null;
  } catch {
    return null;
  }
}

/** True only for https URLs whose host resolves exclusively to public addresses. */
export async function isSafeCallbackUrl(raw: string, resolve: (host: string) => Promise<string[]> = defaultResolve) {
  return (await resolvePublicCallback(raw, resolve)) !== null;
}

type HttpsRequester = (
  url: URL,
  options: RequestOptions & { servername?: string },
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

/** Sends an HTTPS POST pinned to pre-validated public IP addresses, without re-querying DNS or following redirects. */
export async function postPinnedHttps(
  rawUrl: string,
  body: string,
  pinnedAddresses: string[],
  requestImpl: HttpsRequester = httpsRequest,
  timeoutMs = 10_000,
): Promise<number> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") throw new Error("Callback URL must use https");
  if (pinnedAddresses.length === 0 || pinnedAddresses.some((ip) => isPrivateAddress(ip))) {
    throw new Error("Callback requires at least one public pinned IP address");
  }
  const entries = pinnedAddresses.map((address) => ({ address, family: isIP(address) as 4 | 6 }));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const payload = Buffer.from(body, "utf8");

  return new Promise<number>((resolve, reject) => {
    let settled = false;
    let req: ClientRequest | null = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req?.destroy(new Error("Callback request timed out"));
      reject(new Error("Callback request timed out"));
    }, timeoutMs);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    req = requestImpl(
      url,
      {
        method: "POST",
        servername: isIP(host) ? undefined : host,
        headers: {
          Host: url.host,
          "Content-Type": "application/json",
          "Content-Length": String(payload.byteLength),
          "User-Agent": "Hail-Callbacks/1.0",
        },
        lookup: (_hostname, opts, cb) => {
          if (opts && typeof opts === "object" && "all" in opts && opts.all) {
            (cb as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(null, entries);
          } else {
            (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, entries[0].address, entries[0].family);
          }
        },
      },
      (res) => {
        const code = res.statusCode ?? 0;
        res.on("error", () => {});
        res.destroy?.();
        finish(() => resolve(code));
      },
    );
    req.on("error", (err) => finish(() => reject(err)));
    req.write(payload);
    req.end();
  });
}

type Sender = (url: string, body: string, pinnedAddresses?: string[]) => Promise<number>;

const defaultSender: Sender = (url, body, pinnedAddresses = []) => postPinnedHttps(url, body, pinnedAddresses);

/** Delivers due callbacks. 2xx = delivered; anything else retries with backoff, then gives up. */
export async function deliverCallbacks(database: DB, opts: { now?: Date; send?: Sender; resolve?: (h: string) => Promise<string[]> } = {}) {
  const now = opts.now ?? new Date();
  const send = opts.send ?? defaultSender;
  const due = await database
    .select()
    .from(callbackDeliveries)
    .where(and(isNull(callbackDeliveries.deliveredAt), lte(callbackDeliveries.nextAttemptAt, now), lte(callbackDeliveries.attempts, MAX_ATTEMPTS - 1)))
    .orderBy(asc(callbackDeliveries.id))
    .limit(50);
  let delivered = 0;
  for (const d of due) {
    let status = 0;
    const target = await resolvePublicCallback(d.url, opts.resolve);
    if (target) {
      try {
        status = await send(d.url, JSON.stringify(d.payload), target.addresses);
      } catch {
        status = 0;
      }
    } else {
      status = -1; // refused: not a public https URL
    }
    const attempts = d.attempts + 1;
    const ok = status >= 200 && status < 300;
    await database
      .update(callbackDeliveries)
      .set({
        attempts,
        lastStatus: status,
        deliveredAt: ok ? now : null,
        // Refused URLs and exhausted retries stop here (nextAttemptAt far in the future).
        nextAttemptAt: ok ? now : status === -1 || attempts >= MAX_ATTEMPTS ? new Date("9999-12-31") : new Date(now.getTime() + BACKOFF_MS[attempts - 1]),
      })
      .where(eq(callbackDeliveries.id, d.id));
    if (ok) delivered++;
  }
  return { due: due.length, delivered };
}
