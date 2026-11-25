-- P4 Additive Index: guarantees at most one active (non-CANCELLED) replacement
-- appointment per rescheduledFromId, closing parallel/retry double-replacement races.
BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS "Appointment_rescheduledFromId_active_key"
  ON "Appointment"("rescheduledFromId")
  WHERE "rescheduledFromId" IS NOT NULL AND "status" <> 'CANCELLED';

COMMIT;
