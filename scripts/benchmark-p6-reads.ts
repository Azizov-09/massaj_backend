import { performance } from 'perf_hooks';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import {
  AppointmentStatus,
  AttendanceStatus,
  Gender,
  NotificationType,
  PaymentMethod,
  Prisma,
  PrismaClient,
  Role,
  ServiceStatus,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { FinanceService } from '../src/modules/finance/finance.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { PlatformService } from '../src/modules/platform/platform.service';
import { PortalsService } from '../src/modules/portals/portals.service';
import { ReportingQueryService } from '../src/modules/reporting/reporting-query.service';
import { AccessService } from '../src/common/services/access.service';

const TARGET_PARENTS = 200;
const TARGET_APPOINTMENTS = 5000;
const TARGET_TRANSACTIONS = 20000;
const TARGET_NOTIFICATIONS = 2000;
const TARGET_ACTIVITY_LOGS = 2000;

function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.ceil((p / 100) * sortedMs.length) - 1);
  return Number(sortedMs[idx]!.toFixed(2));
}

async function ensureBenchmarkDataset(prisma: PrismaClient): Promise<{
  sampleParentUserId: string;
  sampleParentId: string;
  sampleNotifUserId: string;
}> {
  const existingParents = await prisma.parent.count();
  const existingAppts = await prisma.appointment.count();
  const existingTxs = await prisma.transaction.count();
  const existingNotifs = await prisma.notification.count();
  const existingLogs = await prisma.activityLog.count();

  const parentsToCreate = Math.max(0, TARGET_PARENTS - existingParents);
  if (parentsToCreate > 0) {
    const specUserId = randomUUID();
    const specId = randomUUID();
    const serviceId = randomUUID();
    const batchTag = Date.now().toString().slice(-6);

    await prisma.user.create({
      data: {
        id: specUserId,
        fullName: `Bench Specialist ${batchTag}`,
        phone: `+99891${batchTag}001`.slice(0, 13),
        passwordHash: 'bench-hash',
        role: Role.SPECIALIST,
        status: UserStatus.ACTIVE,
      },
    });
    await prisma.specialist.create({
      data: {
        id: specId,
        userId: specUserId,
        specialization: 'Bench Therapy',
        status: SpecialistStatus.ACTIVE,
      },
    });
    await prisma.service.create({
      data: {
        id: serviceId,
        name: `Bench Massage ${batchTag}`,
        durationMinutes: 45,
        price: 150000,
        status: ServiceStatus.ACTIVE,
      },
    });

    const userRows: Prisma.UserCreateManyInput[] = [];
    const parentRows: Prisma.ParentCreateManyInput[] = [];
    const childRows: Prisma.ChildCreateManyInput[] = [];
    const cpRows: Prisma.ChildParentCreateManyInput[] = [];
    const asgRows: Prisma.ServiceAssignmentCreateManyInput[] = [];
    const walletRows: Prisma.ParentWalletCreateManyInput[] = [];

    for (let i = 0; i < parentsToCreate; i += 1) {
      const uid = randomUUID();
      const pid = randomUUID();
      const seq = existingParents + i + 1;
      const phone = `+99888${String(seq).padStart(7, '0')}`;
      userRows.push({
        id: uid,
        fullName: `Bench Parent ${seq}`,
        phone,
        passwordHash: 'bench-hash',
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
      });
      parentRows.push({ id: pid, userId: uid });

      // Half debtors, half positive balances so ORDER BY netUZS scans selectively
      const net = i % 2 === 0 ? BigInt(-(100000 + (i % 20) * 25000)) : BigInt(150000 + (i % 15) * 20000);
      walletRows.push({
        id: randomUUID(),
        parentId: pid,
        netUZS: net,
      });

      for (let c = 0; c < 2; c += 1) {
        const cid = randomUUID();
        childRows.push({
          id: cid,
          firstName: `Child${seq}_${c}`,
          lastName: 'Bench',
          birthDate: new Date('2021-01-15T00:00:00Z'),
          gender: c === 0 ? Gender.MALE : Gender.FEMALE,
        });
        cpRows.push({
          id: randomUUID(),
          childId: cid,
          parentId: pid,
          relationship: 'Parent',
          isPrimary: true,
        });
        asgRows.push({
          id: randomUUID(),
          childId: cid,
          parentId: pid,
          serviceId,
          specialistId: specId,
          serviceNameSnapshot: `Bench Massage ${batchTag}`,
          priceSnapshot: 150000,
          durationMinutesSnapshot: 45,
          totalSessions: 20,
          completedSessions: 10,
          startDate: new Date('2026-11-01T00:00:00Z'),
          workingDays: [1, 3, 5],
        });
      }
    }

    await prisma.user.createMany({ data: userRows });
    await prisma.parent.createMany({ data: parentRows });
    await prisma.child.createMany({ data: childRows });
    await prisma.childParent.createMany({ data: cpRows });
    await prisma.serviceAssignment.createMany({ data: asgRows });
    await prisma.parentWallet.createMany({ data: walletRows });
  }

  const allParents = await prisma.parent.findMany({
    take: TARGET_PARENTS,
    select: { id: true, userId: true },
    orderBy: { createdAt: 'asc' },
  });
  const allAssignments = await prisma.serviceAssignment.findMany({
    take: 400,
    select: { id: true, childId: true, parentId: true, serviceId: true, specialistId: true },
    orderBy: { createdAt: 'asc' },
  });
  const fallbackSpec = await prisma.specialist.findFirstOrThrow({ select: { id: true } });

  const apptsToCreate = Math.max(0, TARGET_APPOINTMENTS - existingAppts);
  if (apptsToCreate > 0 && allAssignments.length > 0) {
    const today = new Date();
    const todayDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    const chunkSize = 1000;
    for (let offset = 0; offset < apptsToCreate; offset += chunkSize) {
      const batch: Prisma.AppointmentCreateManyInput[] = [];
      const limit = Math.min(chunkSize, apptsToCreate - offset);
      for (let i = 0; i < limit; i += 1) {
        const idx = offset + i;
        const asg = allAssignments[idx % allAssignments.length]!;
        const dayShift = (idx % 60) - 30;
        const sched = new Date(todayDate.getTime() + dayShift * 86_400_000);
        const completed = idx % 3 !== 0;
        batch.push({
          id: randomUUID(),
          assignmentId: asg.id,
          childId: asg.childId,
          parentId: asg.parentId,
          specialistId: asg.specialistId ?? fallbackSpec.id,
          serviceId: asg.serviceId,
          serviceNameSnapshot: 'Bench Massage',
          priceSnapshot: 150000,
          durationMinutesSnapshot: 45,
          scheduledDate: sched,
          status: completed ? AppointmentStatus.COMPLETED : AppointmentStatus.SCHEDULED,
          attendanceStatus: completed ? AttendanceStatus.PRESENT : null,
        });
      }
      await prisma.appointment.createMany({ data: batch });
    }
  }

  const existingPayments = await prisma.payment.count();
  const targetPayments = 2500;
  const paymentsToCreate = Math.max(0, targetPayments - existingPayments);
  const createdPayments: Array<{ id: string; parentId: string; paidAt: Date; amount: number }> = [];
  if (paymentsToCreate > 0 && allParents.length > 0) {
    const now = Date.now();
    const chunkSize = 1000;
    for (let offset = 0; offset < paymentsToCreate; offset += chunkSize) {
      const batch: Prisma.PaymentCreateManyInput[] = [];
      const limit = Math.min(chunkSize, paymentsToCreate - offset);
      for (let i = 0; i < limit; i += 1) {
        const idx = offset + i;
        const parent = allParents[idx % allParents.length]!;
        const id = randomUUID();
        const paidAt = new Date(now - (idx % 45) * 86_400_000 - (idx % 12) * 3_600_000);
        const amount = 150000;
        batch.push({
          id,
          parentId: parent.id,
          childId: null,
          amount,
          method: idx % 2 === 0 ? PaymentMethod.CASH : PaymentMethod.CARD,
          paidAt,
          idempotencyKey: `bench:pay:${id}`,
        });
        createdPayments.push({ id, parentId: parent.id, paidAt, amount });
      }
      await prisma.payment.createMany({ data: batch });
    }
  }

  const txsToCreate = Math.max(0, TARGET_TRANSACTIONS - existingTxs);
  if (txsToCreate > 0 && allAssignments.length > 0) {
    const now = Date.now();
    const chunkSize = 2000;
    for (let offset = 0; offset < txsToCreate; offset += chunkSize) {
      const batch: Prisma.TransactionCreateManyInput[] = [];
      const limit = Math.min(chunkSize, txsToCreate - offset);
      for (let i = 0; i < limit; i += 1) {
        const idx = offset + i;
        const asg = allAssignments[idx % allAssignments.length]!;
        const occurredAt = new Date(now - (idx % 45) * 86_400_000 - (idx % 50) * 60_000);
        const payRef = idx < createdPayments.length ? createdPayments[idx] : undefined;
        const type = payRef
          ? TransactionType.PAYMENT
          : idx % 20 === 0
            ? TransactionType.EXPENSE
            : TransactionType.SESSION_CHARGE;
        const direction =
          type === TransactionType.PAYMENT ? TransactionDirection.IN : TransactionDirection.OUT;
        batch.push({
          id: randomUUID(),
          parentId: payRef ? payRef.parentId : asg.parentId,
          childId: type === TransactionType.SESSION_CHARGE ? asg.childId : null,
          paymentId: payRef?.id ?? null,
          assignmentId: type === TransactionType.SESSION_CHARGE ? asg.id : null,
          occurredAt,
          type,
          direction,
          amount: 150000,
          description: `Bench ledger entry ${idx}`,
          idempotencyKey: `bench:tx:${randomUUID()}`,
        });
      }
      await prisma.transaction.createMany({ data: batch });
    }
  }

  const targetParent = allParents[0]!;
  const notifsToCreate = Math.max(0, TARGET_NOTIFICATIONS - existingNotifs);
  if (notifsToCreate > 0 && allParents.length > 0) {
    const batch: Prisma.NotificationCreateManyInput[] = [];
    for (let i = 0; i < notifsToCreate; i += 1) {
      // Concentrate 500 notifications on targetParent.userId so pagination & unreadCount are realistic
      const userId = i < 500 ? targetParent.userId : allParents[i % allParents.length]!.userId;
      batch.push({
        id: randomUUID(),
        userId,
        type: i % 3 === 0 ? NotificationType.PAYMENT : NotificationType.APPOINTMENT,
        title: `Bench notice ${i}`,
        message: 'Synthetic benchmark notification payload',
        readAt: i % 4 === 0 ? new Date() : null,
        dedupeKey: `bench:notif:${randomUUID()}`,
      });
    }
    await prisma.notification.createMany({ data: batch });
  }

  const logsToCreate = Math.max(0, TARGET_ACTIVITY_LOGS - existingLogs);
  if (logsToCreate > 0) {
    const batch: Prisma.ActivityLogCreateManyInput[] = [];
    for (let i = 0; i < logsToCreate; i += 1) {
      batch.push({
        id: randomUUID(),
        userId: i % 5 === 0 ? null : targetParent.userId,
        action: i % 2 === 0 ? 'PAYMENT_RECORDED' : 'APPOINTMENT_CREATED',
        entity: i % 2 === 0 ? 'Payment' : 'Appointment',
        description: `Bench activity ${i}`,
      });
    }
    await prisma.activityLog.createMany({ data: batch });
  }

  return {
    sampleParentUserId: targetParent.userId,
    sampleParentId: targetParent.id,
    sampleNotifUserId: targetParent.userId,
  };
}

async function runExplainSuite(
  prisma: PrismaClient,
  sampleParentId: string,
  sampleUserId: string,
): Promise<void> {
  await prisma.$executeRawUnsafe(
    'ANALYZE "ParentWallet", "Appointment", "Payment", "Transaction", "Notification", "ActivityLog"',
  );

  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
  const todayIso = todayStart.toISOString().slice(0, 10);

  const queries: Array<{ name: string; sql: Prisma.Sql }> = [
    {
      name: '1_dashboard_today_appointments',
      sql: Prisma.sql`
        SELECT COUNT(*)::int AS total
        FROM "Appointment" a
        WHERE a."scheduledDate" = ${new Date(`${todayIso}T00:00:00.000Z`)}::date
      `,
    },
    {
      name: '2_payments_list_paginated',
      sql: Prisma.sql`
        SELECT id, "parentId", amount, "paidAt"
        FROM "Payment"
        ORDER BY "paidAt" DESC, id DESC
        LIMIT 50 OFFSET 0
      `,
    },
    {
      name: '3_parent_my_payments_paginated',
      sql: Prisma.sql`
        SELECT id, "parentId", amount, "paidAt"
        FROM "Payment"
        WHERE "parentId" = ${sampleParentId}::uuid
        ORDER BY "paidAt" DESC, id DESC
        LIMIT 50 OFFSET 0
      `,
    },
    {
      name: '4_debtors_wallet_paginated',
      sql: Prisma.sql`
        SELECT pw."parentId", pw."netUZS"
        FROM "ParentWallet" pw
        WHERE pw."netUZS" < 0
        ORDER BY pw."netUZS" ASC, pw."parentId" ASC
        LIMIT 50 OFFSET 0
      `,
    },
    {
      name: '5_transactions_financial_report_range',
      sql: Prisma.sql`
        SELECT id, "parentId", type, direction, amount, "occurredAt", "createdAt"
        FROM "Transaction" t
        WHERE (t."occurredAt" >= ${sevenDaysAgo} AND t."occurredAt" < ${now})
           OR (t."occurredAt" IS NULL AND t."createdAt" >= ${sevenDaysAgo} AND t."createdAt" < ${now})
        ORDER BY t."occurredAt" DESC NULLS LAST, t."createdAt" DESC, t.id DESC
        LIMIT 50 OFFSET 0
      `,
    },
    {
      name: '6_notifications_user_paginated',
      sql: Prisma.sql`
        SELECT id, type, title, "readAt", "createdAt"
        FROM "Notification"
        WHERE "userId" = ${sampleUserId}::uuid
        ORDER BY "createdAt" DESC, id DESC
        LIMIT 20 OFFSET 0
      `,
    },
    {
      name: '7_activity_logs_paginated',
      sql: Prisma.sql`
        SELECT id, "userId", action, entity, "createdAt"
        FROM "ActivityLog"
        ORDER BY "createdAt" DESC, id DESC
        LIMIT 20 OFFSET 0
      `,
    },
  ];

  process.stdout.write('\n=== EXPLAIN (ANALYZE, BUFFERS) PLANS ===\n');
  for (const q of queries) {
    const planRows = await prisma.$queryRaw<Array<{ 'QUERY PLAN': string }>>(
      Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${q.sql}`,
    );
    process.stdout.write(`\n--- ${q.name} ---\n`);
    for (const row of planRows) {
      process.stdout.write(`${row['QUERY PLAN']}\n`);
    }
  }
}

async function runBenchmarkSuite(sampleParentUserId: string, sampleNotifUserId: string): Promise<void> {
  let queryCounter = 0;
  const prisma = new PrismaClient({
    log: [{ emit: 'event', level: 'query' }],
  });
  prisma.$on('query', () => {
    queryCounter += 1;
  });
  await prisma.$connect();

  const prismaAsService = prisma as unknown as PrismaService;
  const reporting = new ReportingQueryService(prismaAsService);
  const config = new ConfigService({ sms: { enabled: false } });
  const notifications = new NotificationsService(prismaAsService, config as never);
  const access = new AccessService(prismaAsService);
  const finance = new FinanceService(prismaAsService, notifications, undefined, reporting);
  const portals = new PortalsService(prismaAsService, finance);
  const platform = new PlatformService(prismaAsService, access);

  const measure = async (label: string, fn: () => Promise<unknown>, iterations = 20) => {
    await fn(); // warmup
    const timings: number[] = [];
    let sqlQueriesPerCall = 0;
    for (let i = 0; i < iterations; i += 1) {
      const beforeSql = queryCounter;
      const t0 = performance.now();
      await fn();
      const dt = performance.now() - t0;
      sqlQueriesPerCall = queryCounter - beforeSql;
      timings.push(dt);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    process.stdout.write(
      `BENCH | ${label.padEnd(28)} | sql=${String(sqlQueriesPerCall).padStart(2)} | p50=${percentile(sorted, 50).toFixed(2).padStart(6)}ms | p95=${percentile(sorted, 95).toFixed(2).padStart(6)}ms\n`,
    );
  };

  process.stdout.write('\n=== P6 BENCHMARK RESULTS (20 iterations + 1 warmup) ===\n');
  await measure('analytics/dashboard', () => reporting.getDashboardMetrics());
  await measure('reports/financial(p1,l50)', () => reporting.getFinancialReport({ page: 1, limit: 50 }));
  await measure('finance/debtors(p1,l50)', () => reporting.listPaginatedDebtors(1, 50));
  await measure('parent/my-children', () => portals.parentChildren(sampleParentUserId, 1, 50));
  await measure('parent/my-balance', () => portals.parentState(sampleParentUserId));
  await measure('parent/my-payments', () => portals.parentPayments(sampleParentUserId, { page: 1, limit: 50 }));
  await measure('parent/my-transactions', () =>
    portals.parentTransactions(sampleParentUserId, { page: 1, limit: 50 }),
  );
  await measure('notifications(p1,l20)', () => notifications.listForUser(sampleNotifUserId, 1, 20));
  await measure('activity-logs(p1,l20)', () => platform.activityLogs(1, 20));

  await prisma.$disconnect();
}

async function main(): Promise<void> {
  const target = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
  process.stdout.write(
    `[benchmark-p6-reads] Verified target user=${target.username}, host=${target.host}, port=${target.port}, db=${target.databaseName}\n`,
  );

  const mode = process.argv[2] ?? 'benchmark';
  const prisma = new PrismaClient();
  await prisma.$connect();

  try {
    const sample = await ensureBenchmarkDataset(prisma);
    const counts = {
      parents: await prisma.parent.count(),
      children: await prisma.child.count(),
      appointments: await prisma.appointment.count(),
      transactions: await prisma.transaction.count(),
      payments: await prisma.payment.count(),
      parentWallets: await prisma.parentWallet.count(),
      notifications: await prisma.notification.count(),
      activityLogs: await prisma.activityLog.count(),
    };
    process.stdout.write(`DATASET_COUNTS ${JSON.stringify(counts)}\n`);

    await runExplainSuite(prisma, sample.sampleParentId, sample.sampleNotifUserId);
    if (mode === 'benchmark') {
      await prisma.$disconnect();
      await runBenchmarkSuite(sample.sampleParentUserId, sample.sampleNotifUserId);
      return;
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
