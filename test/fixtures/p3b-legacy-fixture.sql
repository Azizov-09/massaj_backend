-- Synthetic P3b legacy fixture targeting schema state immediately after 20261018090000_restore_appointments_and_finance_integrity.
-- Uses 100% synthetic test identities, deterministic UUIDs, valid +998 phones (passing 20261024120000 preflight),
-- and zero real patient/client data.

BEGIN;

-- 1. Users (1 unlinked owner SUPER_ADMIN, 1 active SPECIALIST, 2 PARENT accounts)
INSERT INTO "User" ("id", "fullName", "phone", "passwordHash", "role", "status", "updatedAt")
VALUES
  ('a0000000-0000-4000-8000-000000000001', 'Synthetic Clinic Owner', '+998901110001', 'synthetic-hash-1', 'SUPER_ADMIN', 'ACTIVE', NOW()),
  ('a0000000-0000-4000-8000-000000000002', 'Synthetic Treating Specialist', '+998901110002', 'synthetic-hash-2', 'SPECIALIST', 'ACTIVE', NOW()),
  ('a0000000-0000-4000-8000-000000000003', 'Synthetic Parent One', '+998901110003', 'synthetic-hash-3', 'PARENT', 'ACTIVE', NOW()),
  ('a0000000-0000-4000-8000-000000000004', 'Synthetic Parent Two', '+998901110004', 'synthetic-hash-4', 'PARENT', 'ACTIVE', NOW());

-- 2. Admin (linked to Owner; note Owner intentionally has NO Specialist row yet for P3b backfill testing)
INSERT INTO "Admin" ("id", "userId", "updatedAt")
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', NOW());

-- 3. Specialist (1 active specialist for legacy appointments/assessments)
INSERT INTO "Specialist" ("id", "userId", "specialization", "experienceYears", "status", "updatedAt")
VALUES
  ('c0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'Pediatric Massage', 7, 'ACTIVE', NOW());

-- 4. Parents (2 parents)
INSERT INTO "Parent" ("id", "userId", "address", "updatedAt")
VALUES
  ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000003', 'Tashkent Synthetic 1', NOW()),
  ('d0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'Tashkent Synthetic 2', NOW());

-- 5. Children (3 children: child-3 deliberately has 2 guardians with isPrimary=false on both for ambiguous schedule-backfill guard)
INSERT INTO "Child" ("id", "firstName", "lastName", "birthDate", "gender", "status", "updatedAt")
VALUES
  ('e0000000-0000-4000-8000-000000000001', 'SynChildOne', 'Legacy', '2019-03-10', 'MALE', 'ACTIVE', NOW()),
  ('e0000000-0000-4000-8000-000000000002', 'SynChildTwo', 'Legacy', '2020-07-22', 'FEMALE', 'ACTIVE', NOW()),
  ('e0000000-0000-4000-8000-000000000003', 'SynChildThree', 'DualGuardian', '2021-01-15', 'MALE', 'ACTIVE', NOW());

INSERT INTO "ChildParent" ("id", "childId", "parentId", "relationship", "isPrimary")
VALUES
  ('f0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'Mother', true),
  ('f0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'Father', true),
  ('f0000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000001', 'Mother', false),
  ('f0000000-0000-4000-8000-000000000004', 'e0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000002', 'Father', false);

-- 6. Services
INSERT INTO "Service" ("id", "name", "durationMinutes", "price", "status", "updatedAt")
VALUES
  ('11000000-0000-4000-8000-000000000001', 'Synthetic Massage 45m', 45, 150000, 'ACTIVE', NOW()),
  ('11000000-0000-4000-8000-000000000002', 'Synthetic Therapy 60m', 60, 200000, 'ACTIVE', NOW());

-- 7. Legacy Appointments (all startAt non-null; child-1, child-2, child-3)
-- Note Asia/Tashkent is UTC+5; 2026-10-05T19:30:00Z = 2026-10-06 00:30 Tashkent date boundary test!
INSERT INTO "Appointment" ("id", "childId", "parentId", "specialistId", "serviceId", "startAt", "endAt", "status", "courseKey", "sequenceNumber", "notes", "updatedAt")
VALUES
  ('12000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', '2026-10-05T19:30:00Z', '2026-10-05T20:15:00Z', 'COMPLETED', 'syn-course-1', 1, 'TZ boundary session', NOW()),
  ('12000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000002', '2026-10-07T09:00:00Z', '2026-10-07T10:00:00Z', 'COMPLETED', 'syn-course-2', 1, 'Child 2 session', NOW()),
  ('12000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000002', '2026-10-09T09:00:00Z', '2026-10-09T10:00:00Z', 'NO_SHOW', 'syn-course-2', 2, 'Legacy no-show', NOW()),
  ('12000000-0000-4000-8000-000000000004', 'e0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000001', '2026-10-10T10:00:00Z', '2026-10-10T10:45:00Z', 'SCHEDULED', NULL, NULL, 'Dual guardian ambiguous test', NOW());

-- 8. Attendance (linked & unlinked, including LATE and NO_SHOW legacy statuses)
INSERT INTO "Attendance" ("id", "childId", "specialistId", "appointmentId", "date", "status", "note", "updatedAt")
VALUES
  ('13000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000001', '2026-10-05T19:30:00Z', 'PRESENT', 'Linked present', NOW()),
  ('13000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000002', '2026-10-07T09:00:00Z', 'LATE', 'Legacy linked late', NOW()),
  ('13000000-0000-4000-8000-000000000003', 'e0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000003', '2026-10-09T09:00:00Z', 'NO_SHOW', 'Legacy linked no-show', NOW()),
  ('13000000-0000-4000-8000-000000000004', 'e0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', NULL, '2026-10-02T08:00:00Z', 'LATE', 'Unlinked legacy attendance 1', NOW()),
  ('13000000-0000-4000-8000-000000000005', 'e0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000001', NULL, '2026-10-03T08:00:00Z', 'NO_SHOW', 'Unlinked legacy attendance 2', NOW());

-- 9. Payments & Ledger Transactions
-- Parent-1 net > 2^31-1 (INT32 max = 2,147,483,647):
--   + 1,500,000,000 + 1,500,000,000 = 3,000,000,000 IN
--   - 150,000 SESSION_CHARGE OUT
--   (plus EXPENSE 500,000 OUT ignored in parent net!)
--   => Parent-1 canonical net = 2,999,850,000 (> 2^31-1!)
-- Parent-2:
--   + 500,000 IN - 200,000 SESSION_CHARGE OUT - 100,000 REFUND OUT => 200,000 net
INSERT INTO "Payment" ("id", "parentId", "childId", "amount", "method", "note", "idempotencyKey", "paidAt")
VALUES
  ('14000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 1500000000, 'TRANSFER', 'Synthetic large deposit 1', 'syn-pay-1', '2026-10-01T10:00:00Z'),
  ('14000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 1500000000, 'TRANSFER', 'Synthetic large deposit 2', 'syn-pay-2', '2026-10-02T10:00:00Z'),
  ('14000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', 500000, 'CASH', 'Synthetic deposit parent 2', 'syn-pay-3', '2026-10-03T10:00:00Z');

INSERT INTO "Transaction" ("id", "parentId", "childId", "paymentId", "appointmentId", "type", "direction", "amount", "description", "idempotencyKey", "createdAt")
VALUES
  ('15000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000001', NULL, 'PAYMENT', 'IN', 1500000000, 'Manual transfer payment 1', 'payment:syn-pay-1', '2026-10-01T10:00:00Z'),
  ('15000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000002', NULL, 'PAYMENT', 'IN', 1500000000, 'Manual transfer payment 2', 'payment:syn-pay-2', '2026-10-02T10:00:00Z'),
  ('15000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', NULL, '12000000-0000-4000-8000-000000000001', 'SESSION_CHARGE', 'OUT', 150000, 'Charge for appointment 1', 'charge:syn-1', '2026-10-05T19:35:00Z'),
  ('15000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000001', NULL, NULL, NULL, 'EXPENSE', 'OUT', 500000, 'Clinic internal EXPENSE ignored in parent wallet', 'expense:syn-1', '2026-10-05T19:40:00Z'),
  ('15000000-0000-4000-8000-000000000005', 'd0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', '14000000-0000-4000-8000-000000000003', NULL, 'PAYMENT', 'IN', 500000, 'Manual cash payment 3', 'payment:syn-pay-3', '2026-10-03T10:00:00Z'),
  ('15000000-0000-4000-8000-000000000006', 'd0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', NULL, '12000000-0000-4000-8000-000000000002', 'SESSION_CHARGE', 'OUT', 200000, 'Charge for appointment 2', 'charge:syn-2', '2026-10-07T09:10:00Z'),
  ('15000000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', '14000000-0000-4000-8000-000000000003', NULL, 'REFUND', 'OUT', 100000, 'Refund for payment 3', 'refund:syn-1', '2026-10-08T10:00:00Z');

-- 10. Assessments (exact "1".."5" strings + descriptive / ambiguous text)
INSERT INTO "Assessment" ("id", "childId", "specialistId", "movement", "coordination", "flexibility", "activityTolerance", "sessionResponse", "professionalObservation", "assessedAt", "updatedAt")
VALUES
  ('16000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', '4', '5', '4/5', 'yaxshi', NULL, 'Mixed exact and unknown scores', '2026-10-05T12:00:00Z', NOW()),
  ('16000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'Yaxshi rivojlanish', '3', '2', '1', 'barqaror', 'Text plus exact 1..3', '2026-10-07T12:00:00Z', NOW());

-- 11. Legacy ANNOUNCEMENT Notification
INSERT INTO "Notification" ("id", "userId", "type", "priority", "title", "message", "dedupeKey", "updatedAt")
VALUES
  ('17000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000003', 'ANNOUNCEMENT', 'NORMAL', 'Legacy Clinic Notice', 'Historical announcement notification row', 'syn-ann-1', NOW());

COMMIT;
