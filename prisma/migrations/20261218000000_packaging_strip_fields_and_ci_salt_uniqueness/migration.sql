-- Packaging strip fields & case-insensitive salt uniqueness
-- 1. Add nullable stripsPerPack and unitsPerStrip columns to Medicine (preserving existing packQuantity & packUnit).
-- 2. Add non-destructive CHECK constraints ensuring positive integers and paired presence for strip packaging.
-- 3. Safely merge any existing case-only or whitespace-only duplicate Salt records before enforcing DB-level uniqueness.
-- 4. Create a PostgreSQL functional unique index on normalized Salt.name (case-insensitive + trimmed + collapsed whitespace).

-- Step 1: Add strip packaging columns to Medicine
ALTER TABLE "Medicine" ADD COLUMN "stripsPerPack" INTEGER;
ALTER TABLE "Medicine" ADD COLUMN "unitsPerStrip" INTEGER;

-- Step 2: Check constraints for strip packaging integrity
ALTER TABLE "Medicine"
  ADD CONSTRAINT "Medicine_stripsPerPack_positive_check"
  CHECK ("stripsPerPack" IS NULL OR "stripsPerPack" > 0);

ALTER TABLE "Medicine"
  ADD CONSTRAINT "Medicine_unitsPerStrip_positive_check"
  CHECK ("unitsPerStrip" IS NULL OR "unitsPerStrip" > 0);

ALTER TABLE "Medicine"
  ADD CONSTRAINT "Medicine_strip_packaging_pair_check"
  CHECK (
    ("stripsPerPack" IS NULL AND "unitsPerStrip" IS NULL)
    OR ("stripsPerPack" IS NOT NULL AND "unitsPerStrip" IS NOT NULL)
  );

-- Step 3: Safely audit and merge any existing case-only or whitespace-only duplicate Salt records
DO $$
DECLARE
  dup_group RECORD;
  survivor_id UUID;
  dup_salt RECORD;
  dup_cs RECORD;
  surv_cs_id UUID;
BEGIN
  FOR dup_group IN
    SELECT LOWER(BTRIM(regexp_replace("name", '\s+', ' ', 'g'))) AS norm_name
    FROM "Salt"
    GROUP BY LOWER(BTRIM(regexp_replace("name", '\s+', ' ', 'g')))
    HAVING COUNT(*) > 1
  LOOP
    -- Pick canonical surviving salt: prefer active, then most CompositionSalt references, then oldest, then deterministic id
    SELECT s."id" INTO survivor_id
    FROM "Salt" s
    WHERE LOWER(BTRIM(regexp_replace(s."name", '\s+', ' ', 'g'))) = dup_group.norm_name
    ORDER BY
      s."active" DESC,
      (SELECT COUNT(*) FROM "CompositionSalt" cs WHERE cs."saltId" = s."id") DESC,
      s."createdAt" ASC,
      s."id" ASC
    LIMIT 1;

    FOR dup_salt IN
      SELECT s."id"
      FROM "Salt" s
      WHERE LOWER(BTRIM(regexp_replace(s."name", '\s+', ' ', 'g'))) = dup_group.norm_name
        AND s."id" <> survivor_id
    LOOP
      -- Migrate all CompositionSalt records referencing the duplicate salt
      FOR dup_cs IN
        SELECT cs."id", cs."amount", cs."unit"
        FROM "CompositionSalt" cs
        WHERE cs."saltId" = dup_salt."id"
      LOOP
        -- Check if surviving salt already has an identical (amount, unit) CompositionSalt
        SELECT cs."id" INTO surv_cs_id
        FROM "CompositionSalt" cs
        WHERE cs."saltId" = survivor_id
          AND cs."amount" = dup_cs."amount"
          AND cs."unit" = dup_cs."unit"
        LIMIT 1;

        IF surv_cs_id IS NOT NULL THEN
          -- Re-point CompositionCompositionSalt links that do not already reference surv_cs_id
          UPDATE "CompositionCompositionSalt" ccs
          SET "compositionSaltId" = surv_cs_id
          WHERE ccs."compositionSaltId" = dup_cs."id"
            AND NOT EXISTS (
              SELECT 1
              FROM "CompositionCompositionSalt" existing_link
              WHERE existing_link."compositionId" = ccs."compositionId"
                AND existing_link."compositionSaltId" = surv_cs_id
            );

          -- Remove any remaining duplicate links for this composition
          DELETE FROM "CompositionCompositionSalt"
          WHERE "compositionSaltId" = dup_cs."id";

          -- Delete the now-unreferenced duplicate CompositionSalt
          DELETE FROM "CompositionSalt"
          WHERE "id" = dup_cs."id";
        ELSE
          -- Reassign CompositionSalt directly to the surviving salt, preserving amount & unit
          UPDATE "CompositionSalt"
          SET "saltId" = survivor_id, "updatedAt" = NOW()
          WHERE "id" = dup_cs."id";
        END IF;
      END LOOP;

      -- Delete the duplicate Salt record now that all references have been migrated
      DELETE FROM "Salt"
      WHERE "id" = dup_salt."id";
    END LOOP;
  END LOOP;
END $$;

-- Step 4: Normalize surrounding and internal whitespace on all remaining Salt names
UPDATE "Salt"
SET "name" = BTRIM(regexp_replace("name", '\s+', ' ', 'g')),
    "updatedAt" = NOW()
WHERE "name" <> BTRIM(regexp_replace("name", '\s+', ' ', 'g'));

-- Step 5: Enforce case-insensitive + whitespace-normalized uniqueness at the PostgreSQL level
CREATE UNIQUE INDEX "Salt_name_normalized_key"
ON "Salt" (LOWER(BTRIM(regexp_replace("name", '\s+', ' ', 'g'))));
