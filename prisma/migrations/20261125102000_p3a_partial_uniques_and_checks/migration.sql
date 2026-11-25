-- P3a Step 3: Install partial unique indexes and domain invariant CHECK constraints.
-- Safety: Valid against clean pre-existing rows (all new columns are NULL or have valid defaults;
-- existing Payment rows still satisfy parentId IS NOT NULL AND paymentId IS NOT NULL AND direction = 'IN';
-- existing Appointment rows satisfy startAt IS NOT NULL AND endAt IS NOT NULL AND endAt > startAt).
-- Overlap policy note for P4:
--   - Option A (DB structural exclusion): CREATE EXTENSION IF NOT EXISTS btree_gist + EXCLUDE USING gist
--     with tsrange("startAt", "endAt", '[)') WHERE ("startAt" IS NOT NULL AND "status" <> 'CANCELLED').
--     Blocks arbitrary range overlaps in DB, but requires superuser/extension permission on managed PG.
--   - Option B (App-level advisory lock + Serializable tx): pg_advisory_xact_lock per specialistId and childId
--     inside Serializable transactions before conflict check. Works on restricted managed PG without extensions
--     and serializes concurrent bookings identically per actor while partial unique indexes guard exact startAt collisions.
--   - Recommendation: Option B + partial unique indexes unless managed PG explicitly permits btree_gist in staging/prod.

BEGIN;

-- Transition billing guard: keeps one non-reversal SESSION_CHARGE per appointmentId until P5 moves
-- billing exclusivity entirely to AppointmentBillingState + IdempotencyOperation (allowing future re-charge after reversal).
CREATE UNIQUE INDEX "Transaction_appointment_charge_once_key"
  ON "Transaction"("appointmentId")
  WHERE "appointmentId" IS NOT NULL
    AND "type" = 'SESSION_CHARGE'
    AND "reversesId" IS NULL;

-- Ensures at most one reversal ledger entry per original transaction.
CREATE UNIQUE INDEX "Transaction_reversesId_key"
  ON "Transaction"("reversesId")
  WHERE "reversesId" IS NOT NULL;

-- Updated payment ledger shape: childId is no longer required for family wallet payments.
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_payment_shape_check" CHECK (
  "type" <> 'PAYMENT'
  OR (
    "paymentId" IS NOT NULL
    AND "parentId" IS NOT NULL
    AND "direction" = 'IN'
  )
);

-- Single transaction / payment upper bound guard (aligns with 2,000,000,000 UZS DTO limit below signed INT32 max).
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_max_check" CHECK ("amount" <= 2000000000);
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_amount_max_check" CHECK ("amount" <= 2000000000);
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_no_self_reversal_check" CHECK (
  "reversesId" IS NULL OR "reversesId" <> "id"
);
-- Only SESSION_CHARGE entries use reversesId; payment refunds use paymentId directly.
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_reverses_type_check" CHECK (
  "reversesId" IS NULL OR "type" = 'SESSION_CHARGE'
);

-- Active slot partial uniques (ignore CANCELLED or unscheduled NULL startAt appointments).
CREATE UNIQUE INDEX "Appointment_specialistId_startAt_active_key"
  ON "Appointment"("specialistId", "startAt")
  WHERE "startAt" IS NOT NULL AND "status" <> 'CANCELLED';

CREATE UNIQUE INDEX "Appointment_childId_startAt_active_key"
  ON "Appointment"("childId", "startAt")
  WHERE "startAt" IS NOT NULL AND "status" <> 'CANCELLED';

-- Appointment schedule & snapshot invariants.
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_time_check" CHECK (
  ("startAt" IS NULL AND "endAt" IS NULL)
  OR ("startAt" IS NOT NULL AND "endAt" IS NOT NULL AND "endAt" > "startAt")
);
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_version_check" CHECK ("version" >= 0);
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_priceSnapshot_check" CHECK (
  "priceSnapshot" IS NULL OR ("priceSnapshot" >= 0 AND "priceSnapshot" <= 2000000000)
);
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_durationSnapshot_check" CHECK (
  "durationMinutesSnapshot" IS NULL OR "durationMinutesSnapshot" > 0
);
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_scheduledLocalTime_check" CHECK (
  "scheduledLocalTime" IS NULL OR "scheduledLocalTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
);

-- ServiceAssignment domain invariants (workingDays uses 0..6 Sun..Sat indexing matching workflow contract).
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_totalSessions_check" CHECK ("totalSessions" > 0);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_completedSessions_check" CHECK (
  "completedSessions" >= 0 AND "completedSessions" <= "totalSessions"
);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_durationMinutesSnapshot_check" CHECK (
  "durationMinutesSnapshot" > 0
);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_priceSnapshot_check" CHECK (
  "priceSnapshot" >= 0 AND "priceSnapshot" <= 2000000000
);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_version_check" CHECK ("version" >= 0);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_workingDays_check" CHECK (
  cardinality("workingDays") > 0 AND "workingDays" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::INTEGER[]
);
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_startTime_check" CHECK (
  "startTime" IS NULL OR "startTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
);

-- Wallet & billing state guards.
ALTER TABLE "ParentWallet" ADD CONSTRAINT "ParentWallet_version_check" CHECK ("version" >= 0);
ALTER TABLE "AppointmentBillingState" ADD CONSTRAINT "AppointmentBillingState_version_check" CHECK ("version" >= 0);
ALTER TABLE "AppointmentBillingState" ADD CONSTRAINT "AppointmentBillingState_chargedAmount_check" CHECK (
  "chargedAmount" IS NULL OR ("chargedAmount" >= 0 AND "chargedAmount" <= 2000000000)
);

-- Clinical 1..5 score range guard (legacy text fields remain unconstrained and readable).
ALTER TABLE "Assessment" ADD CONSTRAINT "Assessment_scores_range_check" CHECK (
  ("movementScore" IS NULL OR "movementScore" BETWEEN 1 AND 5)
  AND ("coordinationScore" IS NULL OR "coordinationScore" BETWEEN 1 AND 5)
  AND ("flexibilityScore" IS NULL OR "flexibilityScore" BETWEEN 1 AND 5)
  AND ("activityToleranceScore" IS NULL OR "activityToleranceScore" BETWEEN 1 AND 5)
  AND ("sessionResponseScore" IS NULL OR "sessionResponseScore" BETWEEN 1 AND 5)
);

COMMIT;
