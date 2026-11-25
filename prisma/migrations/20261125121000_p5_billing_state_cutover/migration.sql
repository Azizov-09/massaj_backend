-- P5 Step 2: Move single-active-charge exclusivity from legacy partial unique index
-- Transaction_appointment_charge_once_key to AppointmentBillingState + IdempotencyOperation,
-- enabling immutable ledger Charge -> Reversal -> Re-charge cycles.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "Transaction"
    WHERE "appointmentId" IS NOT NULL
      AND "type" = 'SESSION_CHARGE'
      AND "reversesId" IS NULL
    GROUP BY "appointmentId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'P5 cutover blocked: duplicate active unreversed SESSION_CHARGE rows found';
  END IF;
END $$;

ALTER TABLE "AppointmentBillingState"
  ADD CONSTRAINT "AppointmentBillingState_activeChargeTransactionId_fkey"
    FOREIGN KEY ("activeChargeTransactionId") REFERENCES "Transaction"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "AppointmentBillingState_lastTransactionId_fkey"
    FOREIGN KEY ("lastTransactionId") REFERENCES "Transaction"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "AppointmentBillingState_state_consistency_check" CHECK (
    ("status" = 'CHARGED' AND "activeChargeTransactionId" IS NOT NULL AND "chargedAmount" IS NOT NULL AND "chargedAmount" > 0)
    OR ("status" = 'FREE' AND "activeChargeTransactionId" IS NULL AND COALESCE("chargedAmount", 0) = 0)
    OR ("status" IN ('UNBILLED', 'REVERSED') AND "activeChargeTransactionId" IS NULL AND "chargedAmount" IS NULL)
  );

DROP INDEX IF EXISTS "Transaction_appointment_charge_once_key";

COMMIT;
