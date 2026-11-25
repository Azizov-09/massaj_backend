-- P3a Step 1: Purely additive expansion (enums, tables, nullable/default columns, FKs, and indexes).
-- Safe for live rollout: adds no NOT NULL columns without defaults, modifies no existing constraints,
-- performs zero row rewrites, and preserves all legacy tables/enums (Employee, Announcement*, ANNOUNCEMENT, LATE, NO_SHOW).
-- Existing runtime services remain compatible while new tables stay idle until P4/P5.

BEGIN;

CREATE TYPE "ServiceAssignmentStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'ARCHIVED');
CREATE TYPE "AppointmentBillingStatus" AS ENUM ('UNBILLED', 'CHARGED', 'REVERSED');
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'FAILED');

CREATE TABLE "ServiceAssignment" (
  "id" UUID NOT NULL,
  "childId" UUID NOT NULL,
  "parentId" UUID NOT NULL,
  "serviceId" UUID NOT NULL,
  "specialistId" UUID,
  "serviceNameSnapshot" VARCHAR(160) NOT NULL,
  "priceSnapshot" INTEGER NOT NULL,
  "durationMinutesSnapshot" INTEGER NOT NULL,
  "totalSessions" INTEGER NOT NULL,
  "completedSessions" INTEGER NOT NULL DEFAULT 0,
  "startDate" DATE NOT NULL,
  "workingDays" INTEGER[] NOT NULL,
  "startTime" VARCHAR(5),
  "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Tashkent',
  "status" "ServiceAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdByUserId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ServiceAssignment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ParentWallet" (
  "id" UUID NOT NULL,
  "parentId" UUID NOT NULL,
  "netUZS" BIGINT NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 0,
  "lastTransactionId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ParentWallet_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AppointmentBillingState" (
  "id" UUID NOT NULL,
  "appointmentId" UUID NOT NULL,
  "status" "AppointmentBillingStatus" NOT NULL DEFAULT 'UNBILLED',
  "activeChargeTransactionId" UUID,
  "lastTransactionId" UUID,
  "chargedAmount" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AppointmentBillingState_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "IdempotencyOperation" (
  "id" UUID NOT NULL,
  "scope" VARCHAR(160) NOT NULL,
  "operationType" VARCHAR(80) NOT NULL,
  "clientKey" VARCHAR(255) NOT NULL,
  "requestHash" VARCHAR(128) NOT NULL,
  "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
  "resourceType" VARCHAR(80),
  "resourceId" UUID,
  "result" JSONB,
  "errorCode" VARCHAR(80),
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "IdempotencyOperation_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Appointment"
  ADD COLUMN "assignmentId" UUID,
  ADD COLUMN "serviceNameSnapshot" VARCHAR(160),
  ADD COLUMN "priceSnapshot" INTEGER,
  ADD COLUMN "durationMinutesSnapshot" INTEGER,
  ADD COLUMN "scheduledDate" DATE,
  ADD COLUMN "scheduledLocalTime" VARCHAR(5),
  ADD COLUMN "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Tashkent',
  ADD COLUMN "attendanceStatus" "AttendanceStatus",
  ADD COLUMN "actualArrivalTime" TIMESTAMP(3),
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "rescheduledFromId" UUID;

ALTER TABLE "Assessment"
  ADD COLUMN "movementScore" INTEGER,
  ADD COLUMN "coordinationScore" INTEGER,
  ADD COLUMN "flexibilityScore" INTEGER,
  ADD COLUMN "activityToleranceScore" INTEGER,
  ADD COLUMN "sessionResponseScore" INTEGER;

ALTER TABLE "Transaction"
  ADD COLUMN "assignmentId" UUID,
  ADD COLUMN "reversesId" UUID,
  ADD COLUMN "idempotencyOperationId" UUID,
  ADD COLUMN "occurredAt" TIMESTAMP(3),
  ADD COLUMN "actorUserId" UUID;

-- Indexes on new tables
CREATE INDEX "ServiceAssignment_childId_status_idx" ON "ServiceAssignment"("childId", "status");
CREATE INDEX "ServiceAssignment_parentId_idx" ON "ServiceAssignment"("parentId");
CREATE INDEX "ServiceAssignment_serviceId_idx" ON "ServiceAssignment"("serviceId");
CREATE INDEX "ServiceAssignment_specialistId_idx" ON "ServiceAssignment"("specialistId");
CREATE INDEX "ServiceAssignment_createdByUserId_idx" ON "ServiceAssignment"("createdByUserId");

CREATE UNIQUE INDEX "ParentWallet_parentId_key" ON "ParentWallet"("parentId");

CREATE UNIQUE INDEX "AppointmentBillingState_appointmentId_key" ON "AppointmentBillingState"("appointmentId");
CREATE UNIQUE INDEX "AppointmentBillingState_activeChargeTransactionId_key" ON "AppointmentBillingState"("activeChargeTransactionId");
CREATE INDEX "AppointmentBillingState_status_idx" ON "AppointmentBillingState"("status");

CREATE UNIQUE INDEX "IdempotencyOperation_scope_operationType_clientKey_key"
  ON "IdempotencyOperation"("scope", "operationType", "clientKey");
CREATE INDEX "IdempotencyOperation_status_createdAt_idx" ON "IdempotencyOperation"("status", "createdAt");
CREATE INDEX "IdempotencyOperation_expiresAt_idx" ON "IdempotencyOperation"("expiresAt");

-- Indexes on extended tables (added before relaxing legacy strict unique indexes)
CREATE INDEX "Appointment_assignmentId_idx" ON "Appointment"("assignmentId");
CREATE INDEX "Appointment_rescheduledFromId_idx" ON "Appointment"("rescheduledFromId");
CREATE INDEX "Appointment_childId_scheduledDate_id_idx" ON "Appointment"("childId", "scheduledDate", "id");
CREATE INDEX "Appointment_specialistId_startAt_idx" ON "Appointment"("specialistId", "startAt");
CREATE INDEX "Appointment_childId_startAt_idx" ON "Appointment"("childId", "startAt");

CREATE INDEX "Transaction_parentId_occurredAt_id_idx" ON "Transaction"("parentId", "occurredAt", "id");
CREATE INDEX "Transaction_appointmentId_idx" ON "Transaction"("appointmentId");
CREATE INDEX "Transaction_assignmentId_idx" ON "Transaction"("assignmentId");
CREATE INDEX "Transaction_reversesId_idx" ON "Transaction"("reversesId");
CREATE INDEX "Transaction_idempotencyOperationId_idx" ON "Transaction"("idempotencyOperationId");
CREATE INDEX "Transaction_actorUserId_idx" ON "Transaction"("actorUserId");

CREATE INDEX "Notification_userId_readAt_createdAt_idx" ON "Notification"("userId", "readAt", "createdAt");

-- Foreign keys
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_childId_fkey"
  FOREIGN KEY ("childId") REFERENCES "Child"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "Parent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_serviceId_fkey"
  FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_specialistId_fkey"
  FOREIGN KEY ("specialistId") REFERENCES "Specialist"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ServiceAssignment" ADD CONSTRAINT "ServiceAssignment_createdByUserId_fkey"
  FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_assignmentId_fkey"
  FOREIGN KEY ("assignmentId") REFERENCES "ServiceAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_rescheduledFromId_fkey"
  FOREIGN KEY ("rescheduledFromId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_assignmentId_fkey"
  FOREIGN KEY ("assignmentId") REFERENCES "ServiceAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_reversesId_fkey"
  FOREIGN KEY ("reversesId") REFERENCES "Transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_idempotencyOperationId_fkey"
  FOREIGN KEY ("idempotencyOperationId") REFERENCES "IdempotencyOperation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_actorUserId_fkey"
  FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ParentWallet" ADD CONSTRAINT "ParentWallet_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "Parent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AppointmentBillingState" ADD CONSTRAINT "AppointmentBillingState_appointmentId_fkey"
  FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
