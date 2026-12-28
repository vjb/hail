import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import { claimBounty } from "./work";

function flattenValues(node: unknown, out: unknown[] = []): unknown[] {
  if (!node || typeof node !== "object") {
    if (node !== undefined) out.push(node);
    return out;
  }
  if ("value" in node && "encoder" in node) {
    out.push((node as { value: unknown }).value);
    return out;
  }
  if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) flattenValues(chunk, out);
  }
  return out;
}

function makeConcurrentClaimDb(opts: { throwWorkerUniqueViolation?: boolean } = {}) {
  const future = new Date(Date.now() + 3_600_000);
  const state = {
    users: [
      {
        id: "usr_w1",
        role: "worker" as const,
        suspendedAt: null,
        paypalEmail: "worker@example.com",
        paypalConnectedAt: new Date(),
      },
    ],
    bounties: [
      { id: "bty_a", status: "open" as string, expiresAt: future, callbackUrl: null },
      { id: "bty_b", status: "open" as string, expiresAt: future, callbackUrl: null },
    ],
    claims: [] as Array<{ id: string; bountyId: string; workerId: string; status: string; expiresAt: Date }>,
    events: [] as Array<Record<string, unknown>>,
  };

  // Re-entrant per-row mutex keyed by "table:id", matching Postgres FOR UPDATE row locking.
  const locks = new Map<string, { holder: number; queue: Array<() => void> }>();
  let nextTxId = 1;

  async function acquireLock(txId: number, key: string, held: Set<string>) {
    while (true) {
      const cur = locks.get(key);
      if (!cur || cur.holder === txId) {
        if (!cur) locks.set(key, { holder: txId, queue: [] });
        held.add(key);
        return;
      }
      await new Promise<void>((resolve) => cur.queue.push(resolve));
    }
  }

  function releaseLocks(txId: number, held: Set<string>) {
    for (const key of held) {
      const cur = locks.get(key);
      if (!cur || cur.holder !== txId) continue;
      const next = cur.queue.shift();
      if (next) {
        locks.delete(key);
        next();
      } else {
        locks.delete(key);
      }
    }
  }

  function makeExecutor(txId: number, held: Set<string>) {
    return {
      select: () => ({
        from: (table: unknown) => {
          const name = getTableName(table as Parameters<typeof getTableName>[0]);
          let whereExpr: unknown;
          let lockRow = false;
          const finish = async () => {
            // Yield so concurrent transactions interleave at every query boundary.
            await Promise.resolve();
            const vals = flattenValues(whereExpr);
            if (name === "users") {
              const id = String(vals[0] ?? "");
              if (lockRow) await acquireLock(txId, `users:${id}`, held);
              return state.users.filter((u) => u.id === id);
            }
            if (name === "bounties") {
              const id = String(vals[0] ?? "");
              if (lockRow) await acquireLock(txId, `bounties:${id}`, held);
              return state.bounties.filter((b) => b.id === id);
            }
            if (name === "claims") {
              if (vals.some((v) => v instanceof Date)) return []; // expireOverdueClaims
              const workerId = String(vals[0] ?? "");
              return state.claims.filter((c) => c.workerId === workerId && c.status === "active");
            }
            return [];
          };
          const chain = {
            where: (w: unknown) => {
              whereExpr = w;
              return chain;
            },
            for: () => {
              lockRow = true;
              return chain;
            },
            then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => finish().then(ok, err),
          };
          return chain;
        },
      }),
      insert: (table: unknown) => {
        const name = getTableName(table as Parameters<typeof getTableName>[0]);
        return {
          values: async (val: Record<string, unknown>) => {
            await Promise.resolve();
            if (name === "claims") {
              if (opts.throwWorkerUniqueViolation) {
                const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "claims_one_active_worker_uq"'), {
                  code: "23505",
                  constraint: "claims_one_active_worker_uq",
                });
                // drizzle-orm 0.45 wraps pg DatabaseError inside DrizzleQueryError.cause
                throw new Error('Failed query: insert into "claims" ("id", "bounty_id", "worker_id", "status", "expires_at") values ($1, $2, $3, default, $4)', {
                  cause: pgErr,
                });
              }
              if (state.claims.some((c) => c.bountyId === val.bountyId && c.status === "active")) {
                throw Object.assign(new Error('duplicate key value violates unique constraint "claims_one_active_uq"'), {
                  code: "23505",
                  constraint: "claims_one_active_uq",
                });
              }
              state.claims.push({
                id: String(val.id),
                bountyId: String(val.bountyId),
                workerId: String(val.workerId),
                status: "active",
                expiresAt: val.expiresAt as Date,
              });
            } else if (name === "bounty_events") {
              state.events.push(val);
            }
          },
        };
      },
      update: (table: unknown) => {
        const name = getTableName(table as Parameters<typeof getTableName>[0]);
        return {
          set: (patch: Record<string, unknown>) => ({
            where: async (whereExpr: unknown) => {
              await Promise.resolve();
              const id = String(flattenValues(whereExpr)[0] ?? "");
              if (name === "bounties") {
                const b = state.bounties.find((x) => x.id === id);
                if (b && typeof patch.status === "string") b.status = patch.status;
              }
            },
          }),
        };
      },
    };
  }

  const rootHeld = new Set<string>();
  const rootExec = makeExecutor(0, rootHeld);
  const db = {
    ...rootExec,
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const txId = nextTxId++;
      const held = new Set<string>();
      try {
        return await fn(makeExecutor(txId, held));
      } finally {
        releaseLocks(txId, held);
      }
    },
  } as unknown as DB;

  return { db, state };
}

describe("one active claim per worker under concurrency (#91)", () => {
  it("serialises two concurrent claims by the same worker on different tasks so only one succeeds", async () => {
    const { db, state } = makeConcurrentClaimDb();
    const results = await Promise.allSettled([
      claimBounty(db, "usr_w1", "bty_a"),
      claimBounty(db, "usr_w1", "bty_b"),
    ]);

    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toMatchObject({
      code: "invalid_state",
      message: "You already have a task reserved. Finish or release it first.",
    });
    expect(state.claims.filter((c) => c.status === "active")).toHaveLength(1);
  });

  it("translates a database unique-index conflict on claims_one_active_worker_uq into the worker-facing message", async () => {
    const { db } = makeConcurrentClaimDb({ throwWorkerUniqueViolation: true });
    await expect(claimBounty(db, "usr_w1", "bty_a")).rejects.toMatchObject({
      code: "invalid_state",
      message: "You already have a task reserved. Finish or release it first.",
    });
  });
});
