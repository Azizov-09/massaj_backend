import { Prisma, PrismaClient } from '@prisma/client';

type DiagnosticRow = {
  identifier: string;
  total: number;
};

type DiagnosticCheck = {
  name: string;
  description: string;
  query: Prisma.Sql;
};

export const DATA_INTEGRITY_CHECKS: DiagnosticCheck[] = [
  {
    name: 'orphanAppointments',
    description: 'Appointments missing a child, parent, specialist, service, or valid parent-child relation.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Appointment" a
      LEFT JOIN "Child" c ON c."id" = a."childId"
      LEFT JOIN "Parent" p ON p."id" = a."parentId"
      LEFT JOIN "Specialist" s ON s."id" = a."specialistId"
      LEFT JOIN "Service" sv ON sv."id" = a."serviceId"
      LEFT JOIN "ChildParent" cp ON cp."childId" = a."childId" AND cp."parentId" = a."parentId"
      WHERE c."id" IS NULL OR p."id" IS NULL OR s."id" IS NULL OR sv."id" IS NULL OR cp."id" IS NULL
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'orphanAttendances',
    description: 'Attendance rows missing required child or optional referenced appointment/specialist records.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Attendance" a
      LEFT JOIN "Child" c ON c."id" = a."childId"
      LEFT JOIN "Specialist" s ON s."id" = a."specialistId"
      LEFT JOIN "Appointment" ap ON ap."id" = a."appointmentId"
      WHERE c."id" IS NULL
        OR (a."specialistId" IS NOT NULL AND s."id" IS NULL)
        OR (a."appointmentId" IS NOT NULL AND ap."id" IS NULL)
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'appointmentAttendanceRelationMismatches',
    description: 'Appointment-linked attendance whose child or specialist differs from the appointment.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Attendance" a
      JOIN "Appointment" ap ON ap."id" = a."appointmentId"
      WHERE a."childId" IS DISTINCT FROM ap."childId"
        OR a."specialistId" IS DISTINCT FROM ap."specialistId"
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'appointmentAttendanceStatusMismatches',
    description: 'Appointment status does not match the recorded attendance outcome.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Attendance" a
      JOIN "Appointment" ap ON ap."id" = a."appointmentId"
      WHERE (a."status" IN ('PRESENT', 'LATE') AND ap."status" <> 'COMPLETED')
        OR (a."status" IN ('ABSENT', 'NO_SHOW') AND ap."status" <> 'NO_SHOW')
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'invalidUserPhoneIdentities',
    description: 'User accounts whose required identity phone is missing or not canonical +998XXXXXXXXX.',
    query: Prisma.sql`
      SELECT u."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "User" u
      WHERE u."phone" IS NULL OR BTRIM(u."phone") = '' OR u."phone" !~ '^\\+998[0-9]{9}$'
      ORDER BY u."id" LIMIT 100`,
  },
  {
    name: 'invalidEmployeePhones',
    description: 'Employee records whose phone is missing or not canonical +998XXXXXXXXX.',
    query: Prisma.sql`
      SELECT e."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Employee" e
      WHERE e."phone" IS NULL OR BTRIM(e."phone") = '' OR e."phone" !~ '^\\+998[0-9]{9}$'
      ORDER BY e."id" LIMIT 100`,
  },
  {
    name: 'duplicateEmployeePhones',
    description: 'Employee phone identities that would violate the new unique constraint.',
    query: Prisma.sql`
      SELECT e."phone" AS identifier, COUNT(*) OVER()::int AS total
      FROM "Employee" e
      GROUP BY e."phone"
      HAVING COUNT(*) > 1
      ORDER BY e."phone" LIMIT 100`,
  },
  {
    name: 'orphanAssessments',
    description: 'Assessments whose child or specialist relation is missing.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Assessment" a
      LEFT JOIN "Child" c ON c."id" = a."childId"
      LEFT JOIN "Specialist" s ON s."id" = a."specialistId"
      WHERE c."id" IS NULL OR s."id" IS NULL
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'orphanProgressRecords',
    description: 'Progress records whose child or specialist relation is missing.',
    query: Prisma.sql`
      SELECT p."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "ProgressEntry" p
      LEFT JOIN "Child" c ON c."id" = p."childId"
      LEFT JOIN "Specialist" s ON s."id" = p."specialistId"
      WHERE c."id" IS NULL OR s."id" IS NULL
      ORDER BY p."id" LIMIT 100`,
  },
  {
    name: 'invalidPaymentRelations',
    description: 'Payments missing a parent, or specifying a child without a valid Child/ChildParent relation (family top-ups allow NULL childId).',
    query: Prisma.sql`
      SELECT p."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Payment" p
      LEFT JOIN "Parent" pr ON pr."id" = p."parentId"
      LEFT JOIN "Child" c ON c."id" = p."childId"
      LEFT JOIN "ChildParent" cp ON cp."childId" = p."childId" AND cp."parentId" = p."parentId"
      WHERE pr."id" IS NULL
         OR (p."childId" IS NOT NULL AND (c."id" IS NULL OR cp."id" IS NULL))
      ORDER BY p."id" LIMIT 100`,
  },
  {
    name: 'paymentLedgerInconsistencies',
    description: 'Payments without exactly one matching PAYMENT ledger row or with an amount mismatch.',
    query: Prisma.sql`
      SELECT p."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Payment" p
      LEFT JOIN "Transaction" t ON t."paymentId" = p."id" AND t."type" = 'PAYMENT'
      GROUP BY p."id", p."amount"
      HAVING COUNT(t."id") <> 1
        OR COALESCE(SUM(t."amount"), 0) <> p."amount"
        OR COUNT(t."id") FILTER (
          WHERE t."parentId" IS DISTINCT FROM p."parentId"
            OR t."childId" IS DISTINCT FROM p."childId"
            OR t."direction" <> 'IN'
        ) > 0
      ORDER BY p."id" LIMIT 100`,
  },
  {
    name: 'orphanPaymentLedgerRows',
    description: 'PAYMENT ledger rows without a valid matching Payment or with mismatched ownership/amount.',
    query: Prisma.sql`
      SELECT t."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Transaction" t
      LEFT JOIN "Payment" p ON p."id" = t."paymentId"
      WHERE t."type" = 'PAYMENT'
        AND (
          p."id" IS NULL
          OR t."parentId" IS DISTINCT FROM p."parentId"
          OR t."childId" IS DISTINCT FROM p."childId"
          OR t."amount" IS DISTINCT FROM p."amount"
          OR t."direction" <> 'IN'
        )
      ORDER BY t."id" LIMIT 100`,
  },
  {
    name: 'invalidFinancialAmounts',
    description: 'Payments or ledger rows containing zero or negative amounts.',
    query: Prisma.sql`
      SELECT issue.identifier, COUNT(*) OVER()::int AS total
      FROM (
        SELECT ('payment:' || "id"::text) AS identifier FROM "Payment" WHERE "amount" <= 0
        UNION ALL
        SELECT ('transaction:' || "id"::text) AS identifier FROM "Transaction" WHERE "amount" <= 0
      ) issue
      ORDER BY issue.identifier LIMIT 100`,
  },
  {
    name: 'duplicateFinancialIdempotencyKeys',
    description: 'Duplicate non-null idempotency keys if database constraints were bypassed.',
    query: Prisma.sql`
      SELECT issue.identifier, COUNT(*) OVER()::int AS total
      FROM (
        SELECT ('payment:' || "idempotencyKey") AS identifier
        FROM "Payment" WHERE "idempotencyKey" IS NOT NULL
        GROUP BY "idempotencyKey" HAVING COUNT(*) > 1
        UNION ALL
        SELECT ('transaction:' || "idempotencyKey") AS identifier
        FROM "Transaction" WHERE "idempotencyKey" IS NOT NULL
        GROUP BY "idempotencyKey" HAVING COUNT(*) > 1
      ) issue
      ORDER BY issue.identifier LIMIT 100`,
  },
  {
    name: 'invalidPaymentNotifications',
    description: 'Payment-success notifications that reference a missing payment.',
    query: Prisma.sql`
      SELECT n."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Notification" n
      LEFT JOIN "Payment" p ON p."id" = n."relatedEntityId"
      WHERE n."type" = 'PAYMENT'
        AND n."relatedEntity" = 'Payment'
        AND (n."relatedEntityId" IS NULL OR p."id" IS NULL)
      ORDER BY n."id" LIMIT 100`,
  },
  {
    name: 'futureClinicalRecords',
    description: 'Assessments or completed progress records dated in the future.',
    query: Prisma.sql`
      SELECT issue.identifier, COUNT(*) OVER()::int AS total
      FROM (
        SELECT ('assessment:' || "id"::text) AS identifier FROM "Assessment" WHERE "assessedAt" > NOW()
        UNION ALL
        SELECT ('progress:' || "id"::text) AS identifier FROM "ProgressEntry" WHERE "occurredAt" > NOW()
      ) issue
      ORDER BY issue.identifier LIMIT 100`,
  },
  {
    name: 'goalsPendingArchive',
    description: 'Historical Goal rows that require an approved archive/drop decision.',
    query: Prisma.sql`
      SELECT g."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Goal" g ORDER BY g."id" LIMIT 100`,
  },
  {
    name: 'unsupportedOutboxEvents',
    description: 'Legacy outbox events for which the current worker has no handler.',
    query: Prisma.sql`
      SELECT o."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "OutboxEvent" o
      WHERE o."eventType" NOT IN ('SEND_SMS_NOTIFICATION')
      ORDER BY o."id" LIMIT 100`,
  },
  {
    name: 'parentWalletLedgerMismatches',
    description: 'Materialized ParentWallet rows whose netUZS differs from non-EXPENSE Transaction bigint aggregate.',
    query: Prisma.sql`
      SELECT pw."parentId"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "ParentWallet" pw
      LEFT JOIN (
        SELECT
          t."parentId",
          SUM(
            CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
          )::bigint AS "ledgerNet"
        FROM "Transaction" t
        WHERE t."parentId" IS NOT NULL
          AND t."type" <> 'EXPENSE'
        GROUP BY t."parentId"
      ) l ON l."parentId" = pw."parentId"
      WHERE pw."netUZS" IS DISTINCT FROM COALESCE(l."ledgerNet", 0::bigint)
      ORDER BY pw."parentId" LIMIT 100`,
  },
  {
    name: 'coldParentsWithUnmaterializedWallets',
    description: 'Parents with non-EXPENSE ledger transactions whose ParentWallet row does not yet exist.',
    query: Prisma.sql`
      SELECT t."parentId"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Transaction" t
      LEFT JOIN "ParentWallet" pw ON pw."parentId" = t."parentId"
      WHERE t."parentId" IS NOT NULL
        AND t."type" <> 'EXPENSE'
        AND pw."id" IS NULL
      GROUP BY t."parentId"
      ORDER BY identifier LIMIT 100`,
  },
  {
    name: 'multipleActiveChargesPerAppointment',
    description: 'Appointments with more than one unreversed outgoing SESSION_CHARGE (double-billing indicator).',
    query: Prisma.sql`
      SELECT t."appointmentId"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Transaction" t
      WHERE t."appointmentId" IS NOT NULL
        AND t."type" = 'SESSION_CHARGE'
        AND t."direction" = 'OUT'
        AND t."reversesId" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "Transaction" r WHERE r."reversesId" = t."id"
        )
      GROUP BY t."appointmentId"
      HAVING COUNT(*) > 1
      ORDER BY t."appointmentId" LIMIT 100`,
  },
  {
    name: 'billingStateChargedInconsistencies',
    description:
      'AppointmentBillingState=CHARGED rows with null/missing/reversed activeChargeTransaction, amount mismatch, or parent/appointment mismatch.',
    query: Prisma.sql`
      SELECT bs."appointmentId"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "AppointmentBillingState" bs
      JOIN "Appointment" a ON a."id" = bs."appointmentId"
      LEFT JOIN "Transaction" t ON t."id" = bs."activeChargeTransactionId"
      WHERE bs."status" = 'CHARGED'
        AND (
          bs."activeChargeTransactionId" IS NULL
          OR t."id" IS NULL
          OR t."type" <> 'SESSION_CHARGE'
          OR t."direction" <> 'OUT'
          OR t."reversesId" IS NOT NULL
          OR t."appointmentId" IS DISTINCT FROM bs."appointmentId"
          OR t."parentId" IS DISTINCT FROM a."parentId"
          OR (bs."chargedAmount" IS NOT NULL AND t."amount" IS DISTINCT FROM bs."chargedAmount")
          OR EXISTS (SELECT 1 FROM "Transaction" r WHERE r."reversesId" = t."id")
        )
      ORDER BY bs."appointmentId" LIMIT 100`,
  },
  {
    name: 'billingStateNonChargedWithActiveCharge',
    description:
      'AppointmentBillingState=REVERSED/FREE/UNBILLED rows that still reference activeChargeTransactionId or have an unreversed SESSION_CHARGE.',
    query: Prisma.sql`
      SELECT bs."appointmentId"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "AppointmentBillingState" bs
      WHERE bs."status" IN ('REVERSED', 'FREE', 'UNBILLED')
        AND (
          bs."activeChargeTransactionId" IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM "Transaction" t
            WHERE t."appointmentId" = bs."appointmentId"
              AND t."type" = 'SESSION_CHARGE'
              AND t."direction" = 'OUT'
              AND t."reversesId" IS NULL
              AND NOT EXISTS (SELECT 1 FROM "Transaction" r WHERE r."reversesId" = t."id")
          )
        )
      ORDER BY bs."appointmentId" LIMIT 100`,
  },
  {
    name: 'invalidSessionChargeReversals',
    description:
      'SESSION_CHARGE reversal/direction anomalies: orphan reversesId, duplicate reversals for the same charge, or amount/parent/appointment mismatch.',
    query: Prisma.sql`
      SELECT t."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Transaction" t
      LEFT JOIN "Transaction" orig ON orig."id" = t."reversesId"
      WHERE (
        (t."reversesId" IS NOT NULL AND (
          orig."id" IS NULL
          OR t."type" <> 'SESSION_CHARGE'
          OR orig."type" <> 'SESSION_CHARGE'
          OR t."direction" <> 'IN'
          OR orig."direction" <> 'OUT'
          OR orig."reversesId" IS NOT NULL
          OR t."amount" IS DISTINCT FROM orig."amount"
          OR t."parentId" IS DISTINCT FROM orig."parentId"
          OR t."appointmentId" IS DISTINCT FROM orig."appointmentId"
          OR EXISTS (
            SELECT 1 FROM "Transaction" dup
            WHERE dup."reversesId" = t."reversesId" AND dup."id" <> t."id"
          )
        ))
        OR (t."type" = 'SESSION_CHARGE' AND t."direction" = 'IN' AND t."reversesId" IS NULL)
        OR (t."type" = 'SESSION_CHARGE' AND t."direction" = 'OUT' AND t."reversesId" IS NOT NULL)
      )
      ORDER BY t."id" LIMIT 100`,
  },
  {
    name: 'assignmentCompletedSessionsMismatches',
    description:
      'ServiceAssignment rows whose materialized completedSessions differs from canonical COMPLETED appointments count.',
    query: Prisma.sql`
      SELECT sa."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "ServiceAssignment" sa
      LEFT JOIN (
        SELECT a."assignmentId", COUNT(*)::int AS "completedCount"
        FROM "Appointment" a
        WHERE a."assignmentId" IS NOT NULL
          AND a."status" = 'COMPLETED'
        GROUP BY a."assignmentId"
      ) c ON c."assignmentId" = sa."id"
      WHERE sa."completedSessions" IS DISTINCT FROM COALESCE(c."completedCount", 0)
      ORDER BY sa."id" LIMIT 100`,
  },
  {
    name: 'cancelledAppointmentWithActiveCharge',
    description: 'CANCELLED appointments that still have CHARGED billingState or an unreversed SESSION_CHARGE.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Appointment" a
      LEFT JOIN "AppointmentBillingState" bs ON bs."appointmentId" = a."id"
      WHERE a."status" = 'CANCELLED'
        AND (
          bs."status" = 'CHARGED'
          OR EXISTS (
            SELECT 1 FROM "Transaction" t
            WHERE t."appointmentId" = a."id"
              AND t."type" = 'SESSION_CHARGE'
              AND t."direction" = 'OUT'
              AND t."reversesId" IS NULL
              AND NOT EXISTS (SELECT 1 FROM "Transaction" r WHERE r."reversesId" = t."id")
          )
        )
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'legacyChargeWithoutBillingState',
    description: 'Appointments with an unreversed SESSION_CHARGE (or PRESENT/COMPLETED status) but missing AppointmentBillingState.',
    query: Prisma.sql`
      SELECT a."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Appointment" a
      LEFT JOIN "AppointmentBillingState" bs ON bs."appointmentId" = a."id"
      WHERE bs."id" IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM "Transaction" t
            WHERE t."appointmentId" = a."id"
              AND t."type" = 'SESSION_CHARGE'
              AND t."direction" = 'OUT'
              AND t."reversesId" IS NULL
              AND NOT EXISTS (SELECT 1 FROM "Transaction" r WHERE r."reversesId" = t."id")
          )
          OR a."status" = 'COMPLETED'
          OR a."attendanceStatus" IN ('PRESENT', 'LATE')
        )
      ORDER BY a."id" LIMIT 100`,
  },
  {
    name: 'excessPaymentRefunds',
    description: 'Payments where cumulative REFUND OUT ledger transactions exceed Payment.amount.',
    query: Prisma.sql`
      SELECT p."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Payment" p
      JOIN "Transaction" t
        ON t."type" = 'REFUND'
       AND t."direction" = 'OUT'
       AND (
         t."paymentId" = p."id"
         OR t."description" LIKE ('Refund for payment ' || p."id"::text || '%')
       )
      GROUP BY p."id", p."amount"
      HAVING COALESCE(SUM(t."amount"::bigint), 0::bigint) > p."amount"::bigint
      ORDER BY p."id" LIMIT 100`,
  },
  {
    name: 'orphanOrInvalidRefundRows',
    description: 'REFUND ledger rows with wrong direction or pointing to a missing/mismatched Payment.',
    query: Prisma.sql`
      SELECT t."id"::text AS identifier, COUNT(*) OVER()::int AS total
      FROM "Transaction" t
      LEFT JOIN "Payment" p ON p."id" = t."paymentId"
      WHERE t."type" = 'REFUND'
        AND (
          t."direction" <> 'OUT'
          OR (
            t."paymentId" IS NOT NULL
            AND (p."id" IS NULL OR t."parentId" IS DISTINCT FROM p."parentId")
          )
        )
      ORDER BY t."id" LIMIT 100`,
  },
];

export interface WalletReconciliationAuditReport {
  mismatches: Array<{
    parentId: string;
    walletNetUZS: string;
    ledgerNetUZS: string;
  }>;
  coldParentsWithTransactions: number;
}

/**
 * Read-only database-side reconciliation check between materialized ParentWallet rows
 * and non-EXPENSE Transaction ledger sums (64-bit integer safe).
 */
export async function auditParentWalletReconciliation(
  prisma: PrismaClient,
): Promise<WalletReconciliationAuditReport> {
  const [mismatches, coldRows] = await Promise.all([
    prisma.$queryRaw<Array<{ parentId: string; walletNetUZS: string; ledgerNetUZS: string }>>(Prisma.sql`
      SELECT
        pw."parentId"::text AS "parentId",
        pw."netUZS"::text AS "walletNetUZS",
        COALESCE(l."ledgerNet", 0::bigint)::text AS "ledgerNetUZS"
      FROM "ParentWallet" pw
      LEFT JOIN (
        SELECT
          t."parentId",
          SUM(
            CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
          )::bigint AS "ledgerNet"
        FROM "Transaction" t
        WHERE t."parentId" IS NOT NULL
          AND t."type" <> 'EXPENSE'
        GROUP BY t."parentId"
      ) l ON l."parentId" = pw."parentId"
      WHERE pw."netUZS" IS DISTINCT FROM COALESCE(l."ledgerNet", 0::bigint)
      ORDER BY pw."parentId" LIMIT 100
    `),
    prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
      SELECT COUNT(DISTINCT t."parentId")::int AS total
      FROM "Transaction" t
      LEFT JOIN "ParentWallet" pw ON pw."parentId" = t."parentId"
      WHERE t."parentId" IS NOT NULL
        AND t."type" <> 'EXPENSE'
        AND pw."id" IS NULL
    `),
  ]);
  return {
    mismatches,
    coldParentsWithTransactions: coldRows[0]?.total ?? 0,
  };
}

export interface DataIntegrityCheckResult {
  check: string;
  description: string;
  status: 'PASS' | 'ISSUES_FOUND' | 'CHECK_FAILED';
  total: number;
  sampleIds: string[];
  sampleLimit: number;
  error?: string;
}

export interface ReadOnlyDataIntegrityReport {
  generatedAt: string;
  mode: 'READ_ONLY';
  checks: number;
  failedChecks: number;
  results: DataIntegrityCheckResult[];
}

export async function runReadOnlyDataIntegrityAudit(
  prisma: PrismaClient,
): Promise<ReadOnlyDataIntegrityReport> {
  const clinicalColumns = await prisma.$queryRaw<Array<{ tableName: string; columnName: string }>>(Prisma.sql`
    SELECT table_name AS "tableName", column_name AS "columnName"
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND ((table_name = 'Assessment' AND column_name = 'assessedAt')
        OR (table_name = 'ProgressEntry' AND column_name = 'occurredAt'))`);
  const goalState = await prisma.$queryRaw<Array<{ exists: boolean }>>(Prisma.sql`
    SELECT to_regclass('"Goal"') IS NOT NULL AS "exists"`);
  const goalTableExists = goalState[0]?.exists === true;
  const hasAssessedAt = clinicalColumns.some(
    (column) => column.tableName === 'Assessment' && column.columnName === 'assessedAt',
  );
  const hasOccurredAt = clinicalColumns.some(
    (column) => column.tableName === 'ProgressEntry' && column.columnName === 'occurredAt',
  );
  const legacyFutureClinicalQuery = Prisma.sql`
    SELECT issue.identifier, COUNT(*) OVER()::int AS total
    FROM (
      SELECT ('assessment:' || "id"::text) AS identifier FROM "Assessment" WHERE "createdAt" > NOW()
      UNION ALL
      SELECT ('progress:' || "id"::text) AS identifier FROM "ProgressEntry" WHERE "createdAt" > NOW()
    ) issue
    ORDER BY issue.identifier LIMIT 100`;
  const effectiveChecks = DATA_INTEGRITY_CHECKS.map((check) => {
    if (check.name === 'futureClinicalRecords' && (!hasAssessedAt || !hasOccurredAt)) {
      return { ...check, query: legacyFutureClinicalQuery };
    }
    if (check.name === 'goalsPendingArchive' && !goalTableExists) {
      return {
        ...check,
        description: 'Retired Goal table is absent.',
        query: Prisma.sql`SELECT NULL::text AS identifier, 0::int AS total WHERE FALSE`,
      };
    }
    return check;
  });
  const results: DataIntegrityCheckResult[] = [{
    check: 'clinicalTimestampMigrationState',
    description: 'Required assessedAt and occurredAt database columns are deployed.',
    status: hasAssessedAt && hasOccurredAt ? 'PASS' : 'ISSUES_FOUND',
    total: Number(!hasAssessedAt) + Number(!hasOccurredAt),
    sampleIds: [
      ...(!hasAssessedAt ? ['Assessment.assessedAt'] : []),
      ...(!hasOccurredAt ? ['ProgressEntry.occurredAt'] : []),
    ],
    sampleLimit: 2,
  }];
  for (const check of effectiveChecks) {
    try {
      const rows = await prisma.$queryRaw<DiagnosticRow[]>(check.query);
      results.push({
        check: check.name,
        description: check.description,
        status: rows.length > 0 ? 'ISSUES_FOUND' : 'PASS',
        total: rows[0]?.total ?? 0,
        sampleIds: rows.map((row) => row.identifier),
        sampleLimit: 100,
      });
    } catch (error) {
      results.push({
        check: check.name,
        description: check.description,
        status: 'CHECK_FAILED',
        total: 0,
        sampleIds: [],
        sampleLimit: 100,
        error: error instanceof Error ? error.message : 'Unknown query failure',
      });
    }
  }

  const failedChecks = results.filter((result) => result.status !== 'PASS').length;
  return {
    generatedAt: new Date().toISOString(),
    mode: 'READ_ONLY',
    checks: results.length,
    failedChecks,
    results,
  };
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production' && process.env.PRODUCTION_DIAGNOSTICS_APPROVED !== 'true') {
    throw new Error(
      'Production diagnostics require explicit approval: set PRODUCTION_DIAGNOSTICS_APPROVED=true for this read-only run.',
    );
  }

  const prisma = new PrismaClient();
  try {
    const report = await runReadOnlyDataIntegrityAudit(prisma);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.failedChecks > 0) process.exitCode = 2;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Data integrity audit failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
