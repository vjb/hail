import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import { setPayPalFetch } from "@/integrations/paypal/client";
import * as withdrawalsMod from "./withdrawals";
import { withdraw } from "./withdrawals";

type TopupState = { id: string; ownerId: string; captureId: string; amountCents: number; refundedCents: number; status: "captured"; capturedAt: Date };
type LedgerState = { id: number; ownerId: string; txnKey: string; account: string; amountCents: number; kind: string; memo?: string };
type WithdrawalState = {
  id: string;
  ownerId: string;
  amountCents: number;
  status: "pending" | "completed" | "failed";
  refunds: Array<{ topupId: string; captureId: string; amountCents: number; refundId?: string; status?: string }>;
  error: string | null;
  createdAt: Date;
};

function flattenSql(node: unknown, out: { strings: string[]; values: unknown[]; cols: string[] } = { strings: [], values: [], cols: [] }) {
  if (!node || typeof node !== "object") {
    if (node !== undefined) out.values.push(node);
    return out;
  }
  if ("name" in node && "table" in node && typeof (node as { name: unknown }).name === "string") {
    out.cols.push((node as { name: string }).name);
    return out;
  }
  if ("value" in node && Array.isArray((node as { value: unknown }).value) && (node as { constructor?: { name?: string } }).constructor?.name === "StringChunk") {
    out.strings.push(((node as { value: string[] }).value).join(""));
    return out;
  }
  if ("value" in node && "encoder" in node) {
    out.values.push((node as { value: unknown }).value);
    return out;
  }
  if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) flattenSql(chunk, out);
    return out;
  }
  return out;
}

function makeFakeDb(ownerId = "usr_owner1", topupCents = 5000) {
  const state = {
    users: [{ id: ownerId }],
    topups: [
      {
        id: "top_1",
        ownerId,
        captureId: "CAP_1",
        amountCents: topupCents,
        refundedCents: 0,
        status: "captured" as const,
        capturedAt: new Date("2026-10-25T00:00:00Z"),
      },
    ] as TopupState[],
    ledger: [
      { id: 1, ownerId, txnKey: "topup:CAP_1", account: "paypal_clearing", amountCents: -topupCents, kind: "topup" },
      { id: 2, ownerId, txnKey: "topup:CAP_1", account: "available", amountCents: topupCents, kind: "topup" },
    ] as LedgerState[],
    withdrawals: [] as WithdrawalState[],
  };

  const available = () => state.ledger.filter((e) => e.ownerId === ownerId && e.account === "available").reduce((s, e) => s + e.amountCents, 0);
  const netSum = () => state.ledger.filter((e) => e.ownerId === ownerId).reduce((s, e) => s + e.amountCents, 0);

  const executor = {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const name = getTableName(table as Parameters<typeof getTableName>[0]);
        let whereExpr: unknown;
        const finish = async () => {
          const info = flattenSql(whereExpr);
          if (name === "users") {
            const id = info.values[0];
            return state.users.filter((u) => u.id === id);
          }
          if (name === "ledger_entries") {
            if (fields && "total" in fields && "account" in fields) {
              const avail = available();
              const held = state.ledger.filter((e) => e.ownerId === ownerId && e.account === "held").reduce((s, e) => s + e.amountCents, 0);
              return [
                { account: "available", total: String(avail) },
                { account: "held", total: String(held) },
              ];
            }
            const keyIdx = info.cols.indexOf("txn_key");
            const txnKey = keyIdx >= 0 ? info.values[0] : undefined;
            return txnKey ? state.ledger.filter((e) => e.txnKey === txnKey) : state.ledger;
          }
          if (name === "topups") {
            if (info.cols.includes("id")) {
              return state.topups.filter((t) => t.id === info.values[0]);
            }
            return state.topups
              .filter((t) => t.ownerId === ownerId && t.status === "captured" && t.amountCents - t.refundedCents > 0)
              .sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());
          }
          if (name === "withdrawals") {
            if (info.cols.includes("id")) {
              return state.withdrawals.filter((w) => w.id === info.values[0]);
            }
            if (info.values.includes("pending")) {
              const cutoff = info.values.find((v): v is Date => v instanceof Date);
              return state.withdrawals.filter((w) => w.status === "pending" && (!cutoff || w.createdAt < cutoff));
            }
            return [...state.withdrawals];
          }
          return [];
        };
        const chain = {
          where: (w: unknown) => {
            whereExpr = w;
            return chain;
          },
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          for: () => chain,
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => finish().then(onFulfilled, onRejected),
        };
        return chain;
      },
    }),
    insert: (table: unknown) => {
      const name = getTableName(table as Parameters<typeof getTableName>[0]);
      return {
        values: (vals: unknown) => {
          let ignoreConflict = false;
          const run = async () => {
            const list = Array.isArray(vals) ? vals : [vals];
            if (name === "withdrawals") {
              for (const v of list as Array<Partial<WithdrawalState>>) {
                state.withdrawals.push({
                  id: v.id!,
                  ownerId: v.ownerId!,
                  amountCents: v.amountCents!,
                  status: (v.status ?? "pending") as WithdrawalState["status"],
                  refunds: [...(v.refunds ?? [])],
                  error: v.error ?? null,
                  createdAt: v.createdAt ?? new Date("2026-10-25T01:00:00Z"),
                });
              }
            } else if (name === "ledger_entries") {
              for (const v of list as Array<Omit<LedgerState, "id">>) {
                const dup = state.ledger.some((e) => e.txnKey === v.txnKey && e.account === v.account);
                if (dup) {
                  if (ignoreConflict) continue;
                  throw new Error(`duplicate key value violates unique constraint "ledger_txn_account_uq" (${v.txnKey}, ${v.account})`);
                }
                state.ledger.push({ id: state.ledger.length + 1, ...v });
              }
            }
          };
          return {
            onConflictDoNothing: () => {
              ignoreConflict = true;
              return { then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => run().then(ok, err) };
            },
            then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => run().then(ok, err),
          };
        },
      };
    },
    update: (table: unknown) => {
      const name = getTableName(table as Parameters<typeof getTableName>[0]);
      return {
        set: (patch: Record<string, unknown>) => ({
          where: async (whereExpr: unknown) => {
            const info = flattenSql(whereExpr);
            const targetId = info.values[0];
            if (name === "topups") {
              const row = state.topups.find((t) => t.id === targetId);
              if (!row) return;
              if (typeof patch.refundedCents === "number") {
                row.refundedCents = patch.refundedCents;
              } else {
                const expr = flattenSql(patch.refundedCents);
                const delta = Number(expr.values[0] ?? 0);
                if (expr.strings.some((s) => s.includes("-"))) row.refundedCents -= delta;
                else row.refundedCents += delta;
              }
            } else if (name === "withdrawals") {
              const row = state.withdrawals.find((w) => w.id === targetId);
              if (!row) return;
              if (patch.refunds !== undefined) row.refunds = patch.refunds as WithdrawalState["refunds"];
              if (patch.status !== undefined) row.status = patch.status as WithdrawalState["status"];
              if (patch.error !== undefined) row.error = patch.error as string | null;
            }
          },
        }),
      };
    },
  };

  const db = {
    ...executor,
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(executor),
  } as unknown as DB;

  return { db, state, ownerId, available, netSum };
}

describe("withdrawals settlement and timeout recovery", () => {
  beforeEach(() => {
    setPayPalFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "tok", expires_in: 3600, scope: "" });
      return Response.json({}, { status: 404 });
    });
  });

  it("rolls back topup refundedCents as well as available balance when PayPal returns CANCELLED", async () => {
    setPayPalFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "tok", expires_in: 3600, scope: "" });
      if (url.includes("/refund")) return Response.json({ id: "REF_CANC", status: "CANCELLED" }, { status: 201 });
      return Response.json({}, { status: 404 });
    });

    const { db, state, ownerId, available, netSum } = makeFakeDb();
    const res = await withdraw(db, ownerId, 2000);
    expect(res.refundedCents).toBe(0);
    expect(available()).toBe(5000);
    expect(netSum()).toBe(0);
    expect(state.topups[0].refundedCents).toBe(0);
    expect(state.withdrawals[0].status).toBe("failed");
  });

  it("keeps a timed-out refund pending instead of double-crediting, then settles later with the same idempotency key", async () => {
    const seenKeys: string[] = [];
    let mode: "timeout" | "completed" = "timeout";
    setPayPalFetch(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "tok", expires_in: 3600, scope: "" });
      if (url.includes("/refund")) {
        seenKeys.push(headers["PayPal-Request-Id"]);
        if (mode === "timeout") throw new TypeError("fetch failed: network timeout");
        return Response.json({ id: "REF_OK", status: "COMPLETED" }, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    });

    const { db, state, ownerId, available, netSum } = makeFakeDb();
    const res = await withdraw(db, ownerId, 2000);

    // Must NOT credit available back while PayPal's outcome is unknown!
    expect(available()).toBe(3000);
    expect(state.topups[0].refundedCents).toBe(2000);
    expect(state.withdrawals[0].status).toBe("pending");
    expect(netSum()).toBe(0);

    // Later sweeper run replays with the exact same PayPal-Request-Id and settles as completed.
    const settle = (withdrawalsMod as Record<string, unknown>).settlePendingWithdrawals as
      | ((database: DB, now?: Date) => Promise<{ checked: number; settled: number }>)
      | undefined;
    expect(typeof settle).toBe("function");

    mode = "completed";
    const swept = await settle!(db, new Date("2026-10-25T02:00:00Z"));
    expect(swept).toEqual({ checked: 1, settled: 1 });
    expect(seenKeys).toEqual([`withdraw_${res.id}_top_1`, `withdraw_${res.id}_top_1`]);
    expect(available()).toBe(3000);
    expect(state.topups[0].refundedCents).toBe(2000);
    expect(state.withdrawals[0].status).toBe("completed");
    expect(netSum()).toBe(0);
  });

  it("recovers a crashed pending withdrawal whose refund PayPal later rejects, crediting back once", async () => {
    setPayPalFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "tok", expires_in: 3600, scope: "" });
      if (url.includes("/refund")) return Response.json({ name: "UNPROCESSABLE_ENTITY" }, { status: 422 });
      return Response.json({}, { status: 404 });
    });

    const { db, state, ownerId, available, netSum } = makeFakeDb();
    // Simulate a crash right after step 1 (debit + topups.refundedCents reserved, status 'pending', no status on parts).
    state.topups[0].refundedCents = 1500;
    state.ledger.push(
      { id: 3, ownerId, txnKey: "withdraw:wdr_crash1", account: "available", amountCents: -1500, kind: "withdraw" },
      { id: 4, ownerId, txnKey: "withdraw:wdr_crash1", account: "paypal_clearing", amountCents: 1500, kind: "withdraw" },
    );
    state.withdrawals.push({
      id: "wdr_crash1",
      ownerId,
      amountCents: 1500,
      status: "pending",
      refunds: [{ topupId: "top_1", captureId: "CAP_1", amountCents: 1500 }],
      error: null,
      createdAt: new Date("2026-10-25T00:10:00Z"),
    });
    expect(available()).toBe(3500);

    const settle = (withdrawalsMod as Record<string, unknown>).settlePendingWithdrawals as
      | ((database: DB, now?: Date) => Promise<{ checked: number; settled: number }>)
      | undefined;
    expect(typeof settle).toBe("function");

    const swept = await settle!(db, new Date("2026-10-25T00:20:00Z"));
    expect(swept).toEqual({ checked: 1, settled: 1 });
    expect(available()).toBe(5000);
    expect(state.topups[0].refundedCents).toBe(0);
    expect(state.withdrawals[0].status).toBe("failed");
    expect(netSum()).toBe(0);
  });
});
