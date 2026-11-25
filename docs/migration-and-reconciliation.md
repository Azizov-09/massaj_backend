# P3a / P3b Deployment, Reconciliation & Audit Guide

> **Deployment & Migration Policy (MANDATORY):**
> 1. **Pre-apply backup**: Take a full `pg_dump` snapshot before running any P3 migration on staging or production.
> 2. **Only `prisma migrate deploy`**: `prisma/schema.prisma` intentionally omits partial unique indexes (`WHERE ...`) and SQL `CHECK` constraints that Prisma schema syntax cannot express natively. **NEVER run `prisma migrate dev` against staging or production** (it will attempt shadow-drift reconciliation and may drop custom constraints). Always run `npx prisma migrate deploy`.
> 3. **Sequential apply in maintenance mode (no concurrent writes)**: The three P3a migrations (`20261125100000_p3a_expand_tables_and_columns` -> `20261125101000_p3a_relax_legacy_constraints` -> `20261125102000_p3a_partial_uniques_and_checks`) MUST be applied together in sequence during a brief write-free maintenance window because step 2 drops global unique indexes (`Transaction_appointmentId_key`, `Appointment_specialistId_startAt_key`, `Appointment_childId_startAt_key`) immediately before step 3 installs replacement partial unique indexes (`Transaction_appointment_charge_once_key`, `Appointment_*_startAt_active_key`).
> 4. **No rollback (Forward-fix only)**: Never roll back P3a with destructive `DROP TABLE`/`DROP COLUMN`. If a post-deploy issue occurs, resolve it via a forward additive/corrective migration or application hotfix.
> 5. **`IdempotencyOperation.expiresAt` retention policy**: `expiresAt` is an optional indexing/TTL hint ONLY for non-financial lookup operations. **Financial operations (`RECORD_PAYMENT`, `REFUND`, `SESSION_CHARGE`, `REVERSE_CHARGE`, `COMMIT_ATTENDANCE`, `TOP_UP`) MUST NEVER be deleted by cleanup jobs**, because ledger rows hold FKs (`idempotencyOperationId`) and permanent audit/replay guarantees depend on keeping them.
> 6. **`Attendance.appointmentId` uniqueness history**: `Attendance_appointmentId_key` has been enforced since `20261018090000_restore_appointments_and_finance_integrity` (not newly introduced in P3a); legacy rows without `appointmentId` (`NULL`) remain valid alongside 1:1 appointment attendance records.
> 7. **P5 Billing-State Cutover (`20261125120000` -> `20261125121000`)**: P3a's transition index `Transaction_appointment_charge_once_key` blocked immutable `Charge -> Reversal -> Re-charge` cycles (`PRESENT -> ABSENT -> PRESENT`). P5 transfers single-active-charge exclusivity to `AppointmentBillingState` (`AppointmentBillingState_appointmentId_key` + `AppointmentBillingState_activeChargeTransactionId_key` + `AppointmentBillingState_state_consistency_check` + FKs to `Transaction`) and retires `Transaction_appointment_charge_once_key` ONLY after retiring legacy `POST /charges` writers and verifying zero unreversed duplicates. Alternative rejected: overloading `reversesId` or mutating `Charge1` would corrupt ledger immutability.

All SQL queries below are **strictly READ-ONLY** (`SELECT` / `WITH` only). Run them against staging in `psql` or your SQL client **before** running any P3b backfill scripts (`--apply`) and again afterward to reconcile counts and financial totals.

> **Important rules:**
> - Never auto-link `Owner <-> Specialist` by name or phone similarity; verify `--owner-user-id` explicitly from query **#9**.
> - Never double-count `Payment` rows alongside `Transaction (type = 'PAYMENT')` rows; `Payment` is the receipt record and `Transaction (PAYMENT, direction = IN)` is the canonical ledger entry.
> - Legacy `courseKey` groups lacking unambiguous metadata must remain **LEGACY READ-ONLY / MANUAL REVIEW** rather than fabricating prices, times, or authors.

---

## 1. Table Row Counts

```sql
SELECT 'User' AS table_name, COUNT(*)::bigint AS row_count FROM "User"
UNION ALL SELECT 'Admin', COUNT(*) FROM "Admin"
UNION ALL SELECT 'Parent', COUNT(*) FROM "Parent"
UNION ALL SELECT 'Specialist', COUNT(*) FROM "Specialist"
UNION ALL SELECT 'Child', COUNT(*) FROM "Child"
UNION ALL SELECT 'ChildParent', COUNT(*) FROM "ChildParent"
UNION ALL SELECT 'Service', COUNT(*) FROM "Service"
UNION ALL SELECT 'ServiceAssignment', COUNT(*) FROM "ServiceAssignment"
UNION ALL SELECT 'Appointment', COUNT(*) FROM "Appointment"
UNION ALL SELECT 'Attendance', COUNT(*) FROM "Attendance"
UNION ALL SELECT 'Assessment', COUNT(*) FROM "Assessment"
UNION ALL SELECT 'ProgressEntry', COUNT(*) FROM "ProgressEntry"
UNION ALL SELECT 'Payment', COUNT(*) FROM "Payment"
UNION ALL SELECT 'Transaction', COUNT(*) FROM "Transaction"
UNION ALL SELECT 'ParentWallet', COUNT(*) FROM "ParentWallet"
UNION ALL SELECT 'AppointmentBillingState', COUNT(*) FROM "AppointmentBillingState"
UNION ALL SELECT 'IdempotencyOperation', COUNT(*) FROM "IdempotencyOperation"
UNION ALL SELECT 'Notification', COUNT(*) FROM "Notification"
UNION ALL SELECT 'NotificationDelivery', COUNT(*) FROM "NotificationDelivery"
UNION ALL SELECT 'NotificationPreference', COUNT(*) FROM "NotificationPreference"
UNION ALL SELECT 'OutboxEvent', COUNT(*) FROM "OutboxEvent"
UNION ALL SELECT 'Employee', COUNT(*) FROM "Employee"
UNION ALL SELECT 'Announcement', COUNT(*) FROM "Announcement"
UNION ALL SELECT 'AnnouncementRecipient', COUNT(*) FROM "AnnouncementRecipient"
ORDER BY table_name;
```

---

## 2. Orphan Foreign Keys Audit

```sql
SELECT 'Appointment->Child' AS relation, a."id"::text AS row_id
FROM "Appointment" a LEFT JOIN "Child" c ON c."id" = a."childId" WHERE c."id" IS NULL
UNION ALL
SELECT 'Appointment->Parent', a."id"::text
FROM "Appointment" a LEFT JOIN "Parent" p ON p."id" = a."parentId" WHERE p."id" IS NULL
UNION ALL
SELECT 'Appointment->Specialist', a."id"::text
FROM "Appointment" a LEFT JOIN "Specialist" s ON s."id" = a."specialistId" WHERE s."id" IS NULL
UNION ALL
SELECT 'Appointment->Service', a."id"::text
FROM "Appointment" a LEFT JOIN "Service" sv ON sv."id" = a."serviceId" WHERE sv."id" IS NULL
UNION ALL
SELECT 'Appointment->ChildParent', a."id"::text
FROM "Appointment" a
LEFT JOIN "ChildParent" cp ON cp."childId" = a."childId" AND cp."parentId" = a."parentId"
WHERE cp."id" IS NULL
UNION ALL
SELECT 'Attendance->Child', at."id"::text
FROM "Attendance" at LEFT JOIN "Child" c ON c."id" = at."childId" WHERE c."id" IS NULL
UNION ALL
SELECT 'Attendance->Appointment', at."id"::text
FROM "Attendance" at LEFT JOIN "Appointment" ap ON ap."id" = at."appointmentId"
WHERE at."appointmentId" IS NOT NULL AND ap."id" IS NULL
UNION ALL
SELECT 'Assessment->Child/Specialist', asmt."id"::text
FROM "Assessment" asmt
LEFT JOIN "Child" c ON c."id" = asmt."childId"
LEFT JOIN "Specialist" s ON s."id" = asmt."specialistId"
WHERE c."id" IS NULL OR s."id" IS NULL
UNION ALL
SELECT 'ProgressEntry->Child/Specialist', pr."id"::text
FROM "ProgressEntry" pr
LEFT JOIN "Child" c ON c."id" = pr."childId"
LEFT JOIN "Specialist" s ON s."id" = pr."specialistId"
WHERE c."id" IS NULL OR s."id" IS NULL
UNION ALL
SELECT 'Payment->Parent', pay."id"::text
FROM "Payment" pay LEFT JOIN "Parent" p ON p."id" = pay."parentId" WHERE p."id" IS NULL
UNION ALL
SELECT 'Payment->Child(when set)', pay."id"::text
FROM "Payment" pay LEFT JOIN "Child" c ON c."id" = pay."childId"
WHERE pay."childId" IS NOT NULL AND c."id" IS NULL
UNION ALL
SELECT 'Transaction->Parent/Payment/Appointment', tx."id"::text
FROM "Transaction" tx
LEFT JOIN "Parent" p ON p."id" = tx."parentId"
LEFT JOIN "Payment" pay ON pay."id" = tx."paymentId"
LEFT JOIN "Appointment" ap ON ap."id" = tx."appointmentId"
WHERE (tx."parentId" IS NOT NULL AND p."id" IS NULL)
   OR (tx."paymentId" IS NOT NULL AND pay."id" IS NULL)
   OR (tx."appointmentId" IS NOT NULL AND ap."id" IS NULL);
```

---

## 3. Duplicate `SESSION_CHARGE` per `appointmentId`

Check both all historical charges and active (non-reversal) charges before creating `Transaction_appointment_charge_once_key`.

```sql
SELECT
  t."appointmentId"::text,
  COUNT(*)::int AS total_charge_rows,
  COUNT(*) FILTER (WHERE t."reversesId" IS NULL)::int AS active_non_reversal_charges,
  ARRAY_AGG(t."id"::text ORDER BY t."createdAt", t."id") AS tx_ids
FROM "Transaction" t
WHERE t."appointmentId" IS NOT NULL
  AND t."type" = 'SESSION_CHARGE'
GROUP BY t."appointmentId"
HAVING COUNT(*) > 1 OR COUNT(*) FILTER (WHERE t."reversesId" IS NULL) > 1;
```

---

## 4. `Payment` ↔ `PAYMENT` Ledger Parity

Note: after P3a relaxes `Payment.childId`, `IS NOT DISTINCT FROM` handles both child-scoped and family-level (`NULL` `childId`) payments cleanly.

```sql
-- 4a. Payments missing a unique matching PAYMENT Transaction row
SELECT
  p."id"::text AS payment_id,
  p."parentId"::text,
  p."childId"::text,
  p."amount" AS payment_amount,
  COUNT(t."id")::int AS ledger_count,
  COALESCE(SUM(t."amount"), 0)::bigint AS ledger_sum
FROM "Payment" p
LEFT JOIN "Transaction" t ON t."paymentId" = p."id" AND t."type" = 'PAYMENT'
GROUP BY p."id", p."parentId", p."childId", p."amount"
HAVING COUNT(t."id") <> 1
   OR COALESCE(SUM(t."amount"), 0) <> p."amount"
   OR COUNT(t."id") FILTER (
     WHERE t."parentId" IS DISTINCT FROM p."parentId"
        OR t."childId" IS DISTINCT FROM p."childId"
        OR t."direction" <> 'IN'
   ) > 0;

-- 4b. Orphan or mismatched PAYMENT ledger rows
SELECT
  t."id"::text AS tx_id,
  t."paymentId"::text,
  t."parentId"::text,
  t."childId"::text,
  t."amount",
  t."direction"
FROM "Transaction" t
LEFT JOIN "Payment" p ON p."id" = t."paymentId"
WHERE t."type" = 'PAYMENT'
  AND (
    p."id" IS NULL
    OR t."parentId" IS DISTINCT FROM p."parentId"
    OR t."childId" IS DISTINCT FROM p."childId"
    OR t."amount" IS DISTINCT FROM p."amount"
    OR t."direction" <> 'IN'
  );
```

---

## 5. `ChildParent.isPrimary` Uniqueness per Child

Identify children with zero primary parents OR more than one primary parent.

```sql
SELECT
  c."id"::text AS child_id,
  c."firstName",
  c."lastName",
  COUNT(cp."id")::int AS total_parent_links,
  COUNT(cp."id") FILTER (WHERE cp."isPrimary")::int AS primary_count
FROM "Child" c
LEFT JOIN "ChildParent" cp ON cp."childId" = c."id"
GROUP BY c."id", c."firstName", c."lastName"
HAVING COUNT(cp."id") FILTER (WHERE cp."isPrimary") <> 1;
```

---

## 6. Legacy `Attendance` without `appointmentId`

```sql
SELECT
  COUNT(*)::int AS unlinked_attendance_count,
  MIN("date") AS oldest_date,
  MAX("date") AS newest_date
FROM "Attendance"
WHERE "appointmentId" IS NULL;
```

---

## 7. Legacy `LATE` and `NO_SHOW` Attendance Breakdown

Confirms enum compatibility and surfaces any historical status mismatches with `Appointment.status`.

```sql
SELECT
  at."status" AS attendance_status,
  ap."status" AS appointment_status,
  (at."appointmentId" IS NULL) AS is_legacy_unlinked,
  COUNT(*)::int AS row_count
FROM "Attendance" at
LEFT JOIN "Appointment" ap ON ap."id" = at."appointmentId"
WHERE at."status" IN ('LATE', 'NO_SHOW')
GROUP BY at."status", ap."status", (at."appointmentId" IS NULL)
ORDER BY at."status", ap."status";
```

---

## 8. `courseKey` Groups & `ServiceAssignment` Backfill Eligibility (Part C.3)

### Reliable Criteria vs Legacy Read-Only Policy

A `courseKey` group is **`ELIGIBLE`** for future `ServiceAssignment` backfill **only when ALL of the following hold from existing DB facts**:
1. Single distinct `childId`, single distinct `parentId`, single distinct `serviceId`, and active valid `ChildParent` link exist.
2. `sequenceNumber` values are distinct, start at `1`, and form a contiguous sequence `1..COUNT(*)` (no missing intermediate sessions) with non-cancelled `total_count >= 1`.
3. `startAt` and `endAt` are present for sessions in the course, and all recorded `SESSION_CHARGE` transactions for appointments in that `courseKey` agree on a single uniform charge `amount` (or if zero charges exist yet, the referenced `Service` row gives the exact priceSnapshot; if charges vary across sessions, flag for review — never average or fabricate).
4. `workingDays` (`0..6` via `EXTRACT(DOW FROM ("startAt" AT TIME ZONE 'Asia/Tashkent'))`) contains only valid weekdays and is non-empty.

Any `courseKey` failing these checks (gaps in `sequenceNumber`, mixed `childId`/`serviceId`/`specialistId`, ambiguous/varying prices across charges, zero appointments, or missing timestamps) is labeled **`LEGACY_READ_ONLY_REVIEW`** and MUST remain unlinked (`assignmentId IS NULL`) pending human review — **never fabricate `priceSnapshot`, `startTime`, `totalSessions`, or `createdByUserId`**.

```sql
WITH course_stats AS (
  SELECT
    a."courseKey",
    COUNT(*)::int AS appointment_count,
    COUNT(*) FILTER (WHERE a."status" <> 'CANCELLED')::int AS non_cancelled_count,
    COUNT(DISTINCT a."childId")::int AS distinct_children,
    COUNT(DISTINCT a."parentId")::int AS distinct_parents,
    COUNT(DISTINCT a."serviceId")::int AS distinct_services,
    COUNT(DISTINCT a."specialistId")::int AS distinct_specialists,
    MIN(a."sequenceNumber") AS min_seq,
    MAX(a."sequenceNumber") AS max_seq,
    COUNT(DISTINCT a."sequenceNumber")::int AS distinct_seqs,
    MIN(a."startAt") AS first_start_at,
    MAX(a."startAt") AS last_start_at,
    ARRAY_AGG(DISTINCT EXTRACT(DOW FROM (a."startAt" AT TIME ZONE 'Asia/Tashkent'))::int)
      FILTER (WHERE a."startAt" IS NOT NULL) AS inferred_dow_0_6,
    COUNT(DISTINCT t."amount") FILTER (WHERE t."type" = 'SESSION_CHARGE' AND t."reversesId" IS NULL)::int AS distinct_charge_prices
  FROM "Appointment" a
  LEFT JOIN "Transaction" t ON t."appointmentId" = a."id"
  WHERE a."courseKey" IS NOT NULL
  GROUP BY a."courseKey"
)
SELECT
  *,
  CASE
    WHEN distinct_children = 1
      AND distinct_parents = 1
      AND distinct_services = 1
      AND distinct_specialists = 1
      AND min_seq = 1
      AND max_seq = appointment_count
      AND distinct_seqs = appointment_count
      AND first_start_at IS NOT NULL
      AND distinct_charge_prices <= 1
    THEN 'ELIGIBLE'
    ELSE 'LEGACY_READ_ONLY_REVIEW'
  END AS backfill_classification
FROM course_stats
ORDER BY backfill_classification DESC, first_start_at NULLS LAST;
```

---

## 9. Non-Owner `Admin` / `Specialist` Account Audit

Use this query to identify exact `--owner-user-id` UUIDs for `link-owner-specialist.ts` and detect legacy separate `SPECIALIST` logins or non-owner `ADMIN` accounts before P3b deploy.

```sql
SELECT
  u."id"::text AS user_id,
  u."fullName",
  u."phone",
  u."role",
  u."status" AS user_status,
  a."id"::text AS admin_id,
  s."id"::text AS specialist_id,
  s."status" AS specialist_status,
  s."specialization"
FROM "User" u
LEFT JOIN "Admin" a ON a."userId" = u."id"
LEFT JOIN "Specialist" s ON s."userId" = u."id"
WHERE u."role" IN ('SUPER_ADMIN', 'ADMIN', 'SPECIALIST')
ORDER BY u."role", u."createdAt";
```

---

## 10. Legacy `ANNOUNCEMENT` Notification & Outbox Rows

```sql
SELECT 'Notification(type=ANNOUNCEMENT)' AS source, COUNT(*)::int AS row_count
FROM "Notification" WHERE "type" = 'ANNOUNCEMENT'
UNION ALL
SELECT 'Announcement', COUNT(*)::int FROM "Announcement"
UNION ALL
SELECT 'AnnouncementRecipient', COUNT(*)::int FROM "AnnouncementRecipient"
UNION ALL
SELECT 'OutboxEvent(ANNOUNCEMENT_PUBLISHED)', COUNT(*)::int
FROM "OutboxEvent" WHERE "eventType" = 'ANNOUNCEMENT_PUBLISHED';
```

---

## 11. Largest Ledger Amounts & `INT32` vs `BigInt` Headroom Check

Verify single transaction ceiling (`<= 2,000,000,000` vs signed `INT32` `2,147,483,647`) and cumulative sums (`BIGINT` / JS `MAX_SAFE_INTEGER = 9,007,199,254,740,991`).

```sql
SELECT
  COUNT(*)::bigint AS total_ledger_rows,
  MAX("amount")::bigint AS max_single_tx_amount,
  COALESCE(SUM("amount") FILTER (WHERE "direction" = 'IN' AND "type" <> 'EXPENSE'), 0)::bigint AS gross_in_uzs,
  COALESCE(SUM("amount") FILTER (WHERE "direction" = 'OUT' AND "type" <> 'EXPENSE'), 0)::bigint AS gross_out_uzs,
  (SELECT MAX("amount") FROM "Payment")::bigint AS max_single_payment_amount
FROM "Transaction";

-- Top 10 largest ledger entries
SELECT "id"::text, "parentId"::text, "type", "direction", "amount", "createdAt"
FROM "Transaction"
ORDER BY "amount" DESC, "createdAt" DESC
LIMIT 10;
```

---

## 12. Family Net Totals per `Parent` (`ParentWallet` Reconciliation)

Compare computed ledger net per family against `ParentWallet.netUZS` before and after `backfill-wallet-opening.ts`.

```sql
WITH ledger_net AS (
  SELECT
    p."id" AS parent_id,
    u."fullName" AS parent_name,
    u."phone" AS parent_phone,
    COALESCE(SUM(
      CASE
        WHEN t."id" IS NULL OR t."type" = 'EXPENSE' THEN 0::bigint
        WHEN t."direction" = 'IN' THEN t."amount"::bigint
        ELSE -(t."amount"::bigint)
      END
    ), 0::bigint) AS computed_net_uzs
  FROM "Parent" p
  JOIN "User" u ON u."id" = p."userId"
  LEFT JOIN "Transaction" t ON t."parentId" = p."id"
  GROUP BY p."id", u."fullName", u."phone"
)
SELECT
  ln.parent_id::text,
  ln.parent_name,
  ln.parent_phone,
  ln.computed_net_uzs,
  GREATEST(ln.computed_net_uzs, 0::bigint) AS computed_balance_uzs,
  GREATEST(-ln.computed_net_uzs, 0::bigint) AS computed_debt_uzs,
  pw."netUZS" AS wallet_net_uzs,
  (pw."id" IS NOT NULL AND pw."netUZS" = ln.computed_net_uzs) AS wallet_in_sync
FROM ledger_net ln
LEFT JOIN "ParentWallet" pw ON pw."parentId" = ln.parent_id
ORDER BY ln.computed_net_uzs ASC, ln.parent_name ASC;
```
