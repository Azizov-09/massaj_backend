-- P5 Step 1: Add FREE to AppointmentBillingStatus for zero-price sessions.
-- Isolated so PostgreSQL commits the enum value prior to CHECK constraint references in Step 2.
ALTER TYPE "AppointmentBillingStatus" ADD VALUE IF NOT EXISTS 'FREE';
