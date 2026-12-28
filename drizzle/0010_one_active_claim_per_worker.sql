-- If a worker already holds more than one active reservation from an earlier race,
-- keep their oldest active reservation and release any extras (reopening their tasks)
-- so the unique index builds cleanly without stranding any task in 'claimed'.
WITH ranked AS (
  SELECT "id", "bounty_id",
         row_number() OVER (PARTITION BY "worker_id" ORDER BY "claimed_at" ASC, "id" ASC) AS rn
  FROM "claims"
  WHERE "status" = 'active'
),
released AS (
  UPDATE "claims" AS c
  SET "status" = 'released'
  FROM ranked AS r
  WHERE c."id" = r."id" AND r.rn > 1
  RETURNING c."id" AS claim_id, c."bounty_id"
),
reopened AS (
  UPDATE "bounties" AS b
  SET "status" = 'open', "updated_at" = now()
  FROM (SELECT DISTINCT "bounty_id" FROM released) AS rel
  WHERE b."id" = rel."bounty_id" AND b."status" = 'claimed'
  RETURNING b."id" AS bounty_id
)
INSERT INTO "bounty_events" ("bounty_id", "from_status", "to_status", "actor", "detail")
SELECT bounty_id,
       'claimed',
       'open',
       'system',
       jsonb_build_object(
         'event', 'claim_expire',
         'rationale', 'Extra concurrent reservation released during migration so one active task remains per worker.'
       )
FROM reopened;
--> statement-breakpoint
CREATE UNIQUE INDEX "claims_one_active_worker_uq" ON "claims" USING btree ("worker_id") WHERE "claims"."status" = 'active';
