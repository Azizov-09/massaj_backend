-- P3a Step 2: Relax overly strict legacy constraints and NOT NULL columns.
-- What:
--   1. Allow Payment.childId to be NULL for family-level wallet deposits.
--   2. Allow Appointment.startAt / Appointment.endAt to be NULL for unscheduled assignment slots.
--   3. Remove global unique index on Transaction(appointmentId) so future ledger reversals can reference appointmentId.
--   4. Remove full-table unique indexes on Appointment(specialistId, startAt) & (childId, startAt) and old time/payment CHECKs
--      so the immediately following migration can install partial unique indexes and updated CHECK constraints.
-- Safety: Non-destructive (zero table/column removal, zero row mutations); existing data remains valid.
-- Affected legacy code paths (minimal nullable compile adaptation in P3a):
--   - FinanceService.presentPayment (handles null Payment.child)
--   - AppointmentsService.create / update & ClinicalService.attendance (handle nullable Appointment.startAt)
--   - FinanceService.recordCharge P2002 handling (protected again by Transaction_appointment_charge_once_key in Step 3)

BEGIN;

ALTER TABLE "Payment" ALTER COLUMN "childId" DROP NOT NULL;

ALTER TABLE "Appointment"
  ALTER COLUMN "startAt" DROP NOT NULL,
  ALTER COLUMN "endAt" DROP NOT NULL;

DROP INDEX IF EXISTS "Transaction_appointmentId_key";
DROP INDEX IF EXISTS "Appointment_specialistId_startAt_key";
DROP INDEX IF EXISTS "Appointment_childId_startAt_key";

ALTER TABLE "Appointment" DROP CONSTRAINT IF EXISTS "Appointment_time_check";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_payment_shape_check";

COMMIT;
