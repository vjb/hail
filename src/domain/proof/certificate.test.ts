import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { DB } from "@/db/client";
import { loadCertificate } from "./certificate";

describe("proof certificate hidden-value redaction", () => {
  it("redacts hidden expected values from checklist reasons and verifier summary", async () => {
    const now = new Date("2026-10-25T15:00:00Z");
    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          const name = getTableName(table as Parameters<typeof getTableName>[0]);
          const finish = async () => {
            if (name === "bounties") {
              return [
                {
                  id: "bty_secret",
                  title: "Check road bike",
                  status: "paid",
                  acceptanceChecklist: ["Frame intact", "Serial matches listing"],
                  checklistExpected: [null, "X1-009871"],
                  deliverables: [{ type: "photo", description: "Serial plate" }],
                  location: null,
                },
              ];
            }
            if (name === "submissions") {
              return [{ id: "sub_1", bountyId: "bty_secret", photoIds: [], location: null, createdAt: now }];
            }
            if (name === "verifications") {
              return [
                {
                  id: 1,
                  submissionId: "sub_1",
                  checklistResults: [
                    { item: "Frame intact", passed: true, reason: "Frame looks clean." },
                    { item: "Serial matches listing", passed: false, reason: "Plate reads X1-004512, not X1-009871." },
                  ],
                  rationale: "Accepted after review even though plate did not read x1 009871.",
                  proofChecks: { photos: [], sameScene: null, concerns: [] },
                },
              ];
            }
            if (name === "bounty_events") {
              return [{ bountyId: "bty_secret", toStatus: "approved", actor: "owner:usr_1", createdAt: now }];
            }
            return [];
          };
          const chain = {
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
            then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => finish().then(ok, err),
          };
          return chain;
        },
      }),
    } as unknown as DB;

    const cert = await loadCertificate(fakeDb, "bty_secret");
    expect(cert).not.toBeNull();
    expect(cert!.items[1].reason).not.toContain("009871");
    expect(cert!.items[1].reason).toContain("[the listing's value]");
    expect(cert!.summary).not.toContain("009871");
    expect(cert!.summary).toContain("[the listing's value]");
  });
});
