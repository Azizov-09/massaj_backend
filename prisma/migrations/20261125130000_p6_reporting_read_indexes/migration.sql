-- P6 Reporting & Read Query Additive Indexes (verified via EXPLAIN ANALYZE on massaj_p3b_test)

CREATE INDEX IF NOT EXISTS "ActivityLog_createdAt_id_idx"
  ON "ActivityLog"("createdAt", "id");

CREATE INDEX IF NOT EXISTS "Appointment_scheduledDate_status_idx"
  ON "Appointment"("scheduledDate", "status");

CREATE INDEX IF NOT EXISTS "Appointment_scheduledDate_scheduledLocalTime_startAt_id_idx"
  ON "Appointment"("scheduledDate", "scheduledLocalTime", "startAt", "id");

CREATE INDEX IF NOT EXISTS "Notification_userId_createdAt_id_idx"
  ON "Notification"("userId", "createdAt", "id");

CREATE INDEX IF NOT EXISTS "ParentWallet_netUZS_parentId_idx"
  ON "ParentWallet"("netUZS", "parentId");

CREATE INDEX IF NOT EXISTS "Payment_paidAt_id_idx"
  ON "Payment"("paidAt", "id");

CREATE INDEX IF NOT EXISTS "Payment_parentId_paidAt_id_idx"
  ON "Payment"("parentId", "paidAt", "id");

CREATE INDEX IF NOT EXISTS "Transaction_occurredAt_createdAt_id_idx"
  ON "Transaction"("occurredAt", "createdAt", "id");

CREATE INDEX IF NOT EXISTS "Transaction_createdAt_id_idx"
  ON "Transaction"("createdAt", "id");

CREATE INDEX IF NOT EXISTS "Transaction_type_direction_occurredAt_idx"
  ON "Transaction"("type", "direction", "occurredAt");
