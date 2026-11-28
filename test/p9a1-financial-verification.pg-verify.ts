import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AppointmentBillingStatus,
  AppointmentStatus,
  AttendanceStatus,
  Gender,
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
import { randomUUID } from 'crypto';
import request from 'supertest';
import { DomainErrorCode } from '../src/common/errors/domain-codes';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { IdempotencyModule } from '../src/common/idempotency/idempotency.module';
import { IdempotencyService } from '../src/common/idempotency/idempotency.service';
import { RequestIdMiddleware } from '../src/common/middleware/request-id.middleware';
import { AccessService } from '../src/common/services/access.service';
import { RequestUser } from '../src/common/types/request-user.type';
import configuration, { AppConfiguration } from '../src/config/configuration';
import {
  auditParentWalletReconciliation,
  runReadOnlyDataIntegrityAudit,
} from '../src/database/data-integrity.audit';
import { PrismaModule } from '../src/database/prisma.module';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { AppointmentSchedulingService } from '../src/modules/appointments/appointment-scheduling.service';
import { AppointmentsController } from '../src/modules/appointments/appointments.controller';
import { AppointmentsService } from '../src/modules/appointments/appointments.service';
import { AttendanceCommandController } from '../src/modules/appointments/attendance-command.controller';
import { AttendanceCommitService } from '../src/modules/appointments/attendance-commit.service';
import { ClinicalController } from '../src/modules/clinical/clinical.controller';
import { ClinicalService } from '../src/modules/clinical/clinical.service';
import { FinanceController } from '../src/modules/finance/finance.controller';
import { FinanceService } from '../src/modules/finance/finance.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { PortalsController } from '../src/modules/portals/portals.controller';
import { PortalsService } from '../src/modules/portals/portals.service';
import { ReportingQueryService } from '../src/modules/reporting/reporting-query.service';
import { ServiceAssignmentsController } from '../src/modules/service-assignments/service-assignments.controller';
import { ServiceAssignmentsService } from '../src/modules/service-assignments/service-assignments.service';
import { DatabaseHealthService } from '../src/database/database-health.service';
import { ProfilesService } from '../src/modules/profiles/profiles.service';
import { AuthRepository } from '../src/modules/auth/auth.repository';
import { AuthService } from '../src/modules/auth/auth.service';
import * as argon2 from 'argon2';

interface TableCountsSnapshot {
  User: number;
  Parent: number;
  Child: number;
  ChildParent: number;
  Service: number;
  Specialist: number;
  ServiceAssignment: number;
  Appointment: number;
  Attendance: number;
  AppointmentBillingState: number;
  ParentWallet: number;
  Payment: number;
  Transaction: number;
  IdempotencyOperation: number;
  ActivityLog: number;
  Notification: number;
  UserSession: number;
}

interface PreExistingDigest {
  paymentCount: number;
  paymentAmountSum: string;
  txCount: number;
  txAmountSum: string;
  walletCount: number;
  walletNetSum: string;
  assignmentCount: number;
  assignmentCompletedSum: number;
}

interface ScenarioIds {
  ownerUser: string;
  ownerSession: string;
  ownerSpecialist: string;
  parentUser: string;
  parent: string;
  child: string;
  service: string;
  assignment: string;
  appointments: string[];
  ownerToken: string;
  ownerActor: RequestUser;
}

interface HttpCommitResponse {
  appointment: {
    id: string;
    startTime: string | null;
    status: AppointmentStatus;
    attendanceStatus: AttendanceStatus | null;
    actualArrivalTime: string | null;
    version: number;
  };
  assignment: {
    id: string;
    completedSessions: number;
    reservedSessions: number;
    totalSessions: number;
    status: string;
  };
  parentAccount: {
    parentId: string;
    balance: number;
    debt: number;
    net: number;
  };
  attendance: {
    id: string;
    appointmentId: string;
    status: AttendanceStatus;
    note: string | null;
  };
}

interface HttpErrorBody {
  code?: string;
  statusCode?: number;
  requestId?: string;
  message?: string | string[];
}

function wrapNextTxBeforeCommit(basePrisma: PrismaService): {
  prisma: PrismaService;
  enteredBeforeCommit: Promise<void>;
  releaseCommit: () => void;
} {
  let markEntered: () => void = () => undefined;
  const enteredBeforeCommit = new Promise<void>((resolve) => {
    markEntered = resolve;
  });

  let releaseCommit: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseCommit = resolve;
  });

  let armed = true;

  const proxied = new Proxy(basePrisma, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return async <R>(
          arg:
            | ((tx: Prisma.TransactionClient) => Promise<R>)
            | Prisma.PrismaPromise<unknown>[],
          options?: {
            maxWait?: number;
            timeout?: number;
            isolationLevel?: Prisma.TransactionIsolationLevel;
          },
        ): Promise<R | unknown[]> => {
          if (typeof arg !== 'function') {
            return target.$transaction([...arg]);
          }
          if (!armed) {
            return target.$transaction(arg, options);
          }
          armed = false;
          return target.$transaction(async (tx) => {
            const result = await arg(tx);
            markEntered();
            await gate;
            return result;
          }, options);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  return { prisma: proxied, enteredBeforeCommit, releaseCommit };
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('P9a.1 Non-Destructive Real PostgreSQL 18 Financial Verification (E1-E20)', () => {
  const runId = `p9a1-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const accessSecret = `p9a1-pg-verify-secret-${runId}-min32chars`;

  let app: INestApplication;
  let prismaA: PrismaService;
  let prismaB: PrismaService;
  let jwt: JwtService;
  let notificationsA: NotificationsService;

  let appointmentsB: AppointmentsService;
  let attendanceCommitB: AttendanceCommitService;
  let financeB: FinanceService;

  const usedPhones = new Set<string>();
  const createdByRun: Record<keyof TableCountsSnapshot, string[]> = {
    User: [],
    Parent: [],
    Child: [],
    ChildParent: [],
    Service: [],
    Specialist: [],
    ServiceAssignment: [],
    Appointment: [],
    Attendance: [],
    AppointmentBillingState: [],
    ParentWallet: [],
    Payment: [],
    Transaction: [],
    IdempotencyOperation: [],
    ActivityLog: [],
    Notification: [],
    UserSession: [],
  };

  let preCounts: TableCountsSnapshot;
  let preDigest: PreExistingDigest;

  const cleanParentIds: string[] = [];
  const cleanAssignmentIds: string[] = [];
  const cleanAppointmentIds: string[] = [];
  const cleanPaymentIds: string[] = [];
  const expectedAnomalyAppointments: string[] = [];
  let e16MismatchParentId = '';
  let e16ColdParentId = '';

  const authHeader = (token: string) => ({ Authorization: `Bearer ${token}` });

  function nextPhone(): string {
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const n = String(Math.floor(1_000_000 + Math.random() * 8_999_999));
      const candidate = `+99855${n}`;
      if (!usedPhones.has(candidate)) {
        usedPhones.add(candidate);
        return candidate;
      }
    }
    throw new Error('Exhausted synthetic phone generation');
  }

  async function readTableCounts(db: PrismaClient): Promise<TableCountsSnapshot> {
    const rows = await db.$queryRaw<Array<TableCountsSnapshot>>`
      SELECT
        (SELECT COUNT(*)::int FROM "User") AS "User",
        (SELECT COUNT(*)::int FROM "Parent") AS "Parent",
        (SELECT COUNT(*)::int FROM "Child") AS "Child",
        (SELECT COUNT(*)::int FROM "ChildParent") AS "ChildParent",
        (SELECT COUNT(*)::int FROM "Service") AS "Service",
        (SELECT COUNT(*)::int FROM "Specialist") AS "Specialist",
        (SELECT COUNT(*)::int FROM "ServiceAssignment") AS "ServiceAssignment",
        (SELECT COUNT(*)::int FROM "Appointment") AS "Appointment",
        (SELECT COUNT(*)::int FROM "Attendance") AS "Attendance",
        (SELECT COUNT(*)::int FROM "AppointmentBillingState") AS "AppointmentBillingState",
        (SELECT COUNT(*)::int FROM "ParentWallet") AS "ParentWallet",
        (SELECT COUNT(*)::int FROM "Payment") AS "Payment",
        (SELECT COUNT(*)::int FROM "Transaction") AS "Transaction",
        (SELECT COUNT(*)::int FROM "IdempotencyOperation") AS "IdempotencyOperation",
        (SELECT COUNT(*)::int FROM "ActivityLog") AS "ActivityLog",
        (SELECT COUNT(*)::int FROM "Notification") AS "Notification",
        (SELECT COUNT(*)::int FROM "UserSession") AS "UserSession"
    `;
    const first = rows[0];
    if (!first) throw new Error('Failed to read table counts');
    return first;
  }

  async function readPreExistingDigest(
    db: PrismaClient,
    excluded: {
      payments: readonly string[];
      txs: readonly string[];
      wallets: readonly string[];
      assignments: readonly string[];
    },
  ): Promise<PreExistingDigest> {
    const payFilter = excluded.payments.length
      ? Prisma.sql`WHERE "id"::text NOT IN (${Prisma.join(excluded.payments)})`
      : Prisma.empty;
    const txFilter = excluded.txs.length
      ? Prisma.sql`WHERE "id"::text NOT IN (${Prisma.join(excluded.txs)})`
      : Prisma.empty;
    const wFilter = excluded.wallets.length
      ? Prisma.sql`WHERE "id"::text NOT IN (${Prisma.join(excluded.wallets)})`
      : Prisma.empty;
    const saFilter = excluded.assignments.length
      ? Prisma.sql`WHERE "id"::text NOT IN (${Prisma.join(excluded.assignments)})`
      : Prisma.empty;

    const [pRow] = await db.$queryRaw<Array<{ cnt: number; s: string }>>(
      Prisma.sql`SELECT COUNT(*)::int AS cnt, COALESCE(SUM("amount"::bigint), 0::bigint)::text AS s FROM "Payment" ${payFilter}`,
    );
    const [tRow] = await db.$queryRaw<Array<{ cnt: number; s: string }>>(
      Prisma.sql`SELECT COUNT(*)::int AS cnt, COALESCE(SUM("amount"::bigint), 0::bigint)::text AS s FROM "Transaction" ${txFilter}`,
    );
    const [wRow] = await db.$queryRaw<Array<{ cnt: number; s: string }>>(
      Prisma.sql`SELECT COUNT(*)::int AS cnt, COALESCE(SUM("netUZS"), 0::bigint)::text AS s FROM "ParentWallet" ${wFilter}`,
    );
    const [aRow] = await db.$queryRaw<Array<{ cnt: number; s: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS cnt, COALESCE(SUM("completedSessions"), 0)::int AS s FROM "ServiceAssignment" ${saFilter}`,
    );
    return {
      paymentCount: pRow?.cnt ?? 0,
      paymentAmountSum: pRow?.s ?? '0',
      txCount: tRow?.cnt ?? 0,
      txAmountSum: tRow?.s ?? '0',
      walletCount: wRow?.cnt ?? 0,
      walletNetSum: wRow?.s ?? '0',
      assignmentCount: aRow?.cnt ?? 0,
      assignmentCompletedSum: aRow?.s ?? 0,
    };
  }

  async function readCanonicalLedgerNet(db: PrismaClient, parentId: string): Promise<bigint> {
    const grouped = await db.transaction.groupBy({
      by: ['direction'],
      where: { parentId, type: { not: TransactionType.EXPENSE } },
      _sum: { amount: true },
    });
    let sum = 0n;
    for (const row of grouped) {
      const amt = BigInt(row._sum?.amount ?? 0);
      sum += row.direction === TransactionDirection.IN ? amt : -amt;
    }
    return sum;
  }

  async function expectWalletEqualsLedger(db: PrismaClient, parentId: string): Promise<bigint> {
    const [wallet, ledgerNet] = await Promise.all([
      db.parentWallet.findUnique({ where: { parentId }, select: { netUZS: true } }),
      readCanonicalLedgerNet(db, parentId),
    ]);
    const walletNet = wallet?.netUZS ?? 0n;
    expect(walletNet).toBe(ledgerNet);
    return walletNet;
  }

  async function signSessionToken(
    userId: string,
    sessionId: string,
    role: Role,
    tokenVersion = 0,
  ): Promise<string> {
    return jwt.signAsync({ sub: userId, sid: sessionId, role, tv: tokenVersion });
  }

  async function createSyntheticScenario(opts: {
    tag: string;
    servicePrice?: number;
    totalSessions?: number;
    initialWalletNet?: bigint | null;
    startDate?: string;
    startTime?: string | null;
    workingDays?: number[];
    createAssignmentViaHttp?: boolean;
  }): Promise<ScenarioIds> {
    const ownerUser = randomUUID();
    const ownerSession = randomUUID();
    const ownerSpecialist = randomUUID();
    const parentUser = randomUUID();
    const parent = randomUUID();
    const child = randomUUID();
    const service = randomUUID();
    const expiresAt = new Date(Date.now() + 86_400_000);
    const servicePrice = opts.servicePrice ?? 50_000;
    const totalSessions = opts.totalSessions ?? 3;

    await prismaA.user.create({
      data: {
        id: ownerUser,
        fullName: `P9a1[${runId}] Owner ${opts.tag}`,
        phone: nextPhone(),
        passwordHash: 'p9a1-synthetic-hash',
        role: Role.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
        specialist: {
          create: {
            id: ownerSpecialist,
            specialization: 'Reabilitatsiya',
            experienceYears: 7,
            workingDays: [1, 2, 3, 4, 5, 6, 7],
            status: SpecialistStatus.ACTIVE,
          },
        },
        sessions: {
          create: {
            id: ownerSession,
            refreshTokenHash: `rt-${runId}-${ownerSession}`,
            expiresAt,
          },
        },
      },
    });
    createdByRun.User.push(ownerUser);
    createdByRun.Specialist.push(ownerSpecialist);
    createdByRun.UserSession.push(ownerSession);

    await prismaA.user.create({
      data: {
        id: parentUser,
        fullName: `P9a1[${runId}] Parent ${opts.tag}`,
        phone: nextPhone(),
        passwordHash: 'p9a1-synthetic-hash',
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
        parent: {
          create: {
            id: parent,
            address: `Synthetic Address ${runId}`,
          },
        },
      },
    });
    createdByRun.User.push(parentUser);
    createdByRun.Parent.push(parent);

    await prismaA.child.create({
      data: {
        id: child,
        firstName: `Aziz-${opts.tag}`,
        lastName: runId.slice(-6),
        birthDate: new Date('2021-05-10T00:00:00.000Z'),
        gender: Gender.MALE,
        parents: {
          create: {
            parentId: parent,
            relationship: 'Mother',
            isPrimary: true,
          },
        },
      },
    });
    createdByRun.Child.push(child);
    createdByRun.ChildParent.push(`${child}:${parent}`);

    await prismaA.service.create({
      data: {
        id: service,
        name: `P9a1[${runId}] Service ${opts.tag}`,
        durationMinutes: 45,
        price: servicePrice,
        status: ServiceStatus.ACTIVE,
      },
    });
    createdByRun.Service.push(service);

    if (opts.initialWalletNet !== null && opts.initialWalletNet !== undefined && opts.initialWalletNet > 0n) {
      const initPayId = randomUUID();
      const initTxId = randomUUID();
      const initWalletId = randomUUID();
      const amountNum = Number(opts.initialWalletNet);
      await prismaA.payment.create({
        data: {
          id: initPayId,
          parentId: parent,
          amount: amountNum,
          method: PaymentMethod.CASH,
          note: `P9a1[${runId}] opening ${opts.tag}`,
          idempotencyKey: `p9a1-open-pay-${initPayId}`,
          paidAt: new Date(Date.now() - 60_000),
        },
      });
      await prismaA.transaction.create({
        data: {
          id: initTxId,
          parentId: parent,
          paymentId: initPayId,
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: amountNum,
          description: `P9a1[${runId}] opening balance`,
          idempotencyKey: `p9a1-open-tx-${initTxId}`,
          occurredAt: new Date(Date.now() - 60_000),
          actorUserId: ownerUser,
        },
      });
      await prismaA.parentWallet.create({
        data: {
          id: initWalletId,
          parentId: parent,
          netUZS: opts.initialWalletNet,
          lastTransactionId: initTxId,
        },
      });
      createdByRun.Payment.push(initPayId);
      createdByRun.Transaction.push(initTxId);
      createdByRun.ParentWallet.push(initWalletId);
    }

    const ownerToken = await signSessionToken(ownerUser, ownerSession, Role.SUPER_ADMIN, 0);
    const ownerActor: RequestUser = {
      id: ownerUser,
      role: Role.SUPER_ADMIN,
      tokenVersion: 0,
      sessionId: ownerSession,
    };

    let assignmentId = '';
    const appointments: string[] = [];
    if (opts.createAssignmentViaHttp !== false) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/service-assignments')
        .set(authHeader(ownerToken))
        .send({
          childId: child,
          serviceId: service,
          totalSessions,
          startDate: opts.startDate ?? '2027-07-05',
          workingDays: opts.workingDays ?? [1, 3, 5],
          startTime: opts.startTime !== undefined ? opts.startTime : '10:00',
          idempotencyKey: `p9a1-asg-${runId}-${opts.tag}-${randomUUID()}`,
        })
        .expect(201);
      assignmentId = (res.body as { id: string }).id;
      const rows = await prismaA.appointment.findMany({
        where: { assignmentId },
        orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      for (const r of rows) {
        appointments.push(r.id);
      }
    }

    return {
      ownerUser,
      ownerSession,
      ownerSpecialist,
      parentUser,
      parent,
      child,
      service,
      assignment: assignmentId,
      appointments,
      ownerToken,
      ownerActor,
    };
  }

  beforeAll(async () => {
    const target = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    process.env.NODE_ENV = 'test';
    process.env.REDIS_URL = '';
    process.env.SMS_ENABLED = 'false';
    process.env.JWT_ACCESS_SECRET = accessSecret;
    process.env.MAX_ASSIGNMENT_SESSIONS = '25';

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [configuration],
        }),
        PrismaModule,
        IdempotencyModule,
        JwtModule.register({ secret: accessSecret }),
      ],
      controllers: [
        AppointmentsController,
        AttendanceCommandController,
        ServiceAssignmentsController,
        FinanceController,
        ClinicalController,
        PortalsController,
      ],
      providers: [
        AccessService,
        AppointmentSchedulingService,
        AppointmentsService,
        AttendanceCommitService,
        ServiceAssignmentsService,
        FinanceService,
        ClinicalService,
        PortalsService,
        NotificationsService,
        ReportingQueryService,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use((req: unknown, res: unknown, next: () => void) =>
      new RequestIdMiddleware().use(req as never, res as never, next),
    );
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: false },
      }),
    );
    await app.init();

    prismaA = app.get(PrismaService);
    jwt = app.get(JwtService);
    notificationsA = app.get(NotificationsService);

    const cfgService = app.get<ConfigService<AppConfiguration>>(ConfigService);
    prismaB = new PrismaService(cfgService);
    await prismaB.onModuleInit();

    const idempotencyB = new IdempotencyService(prismaB);
    const schedulingB = new AppointmentSchedulingService(prismaB);
    const notificationsB = new NotificationsService(prismaB, cfgService);
    const reportingB = new ReportingQueryService(prismaB);
    financeB = new FinanceService(prismaB, notificationsB, idempotencyB, reportingB);
    appointmentsB = new AppointmentsService(prismaB, schedulingB, idempotencyB, notificationsB);
    attendanceCommitB = new AttendanceCommitService(
      prismaB,
      schedulingB,
      financeB,
      idempotencyB,
      notificationsB,
    );

    // Confirm identity on BOTH independent PostgreSQL connections
    const [idRowsA, idRowsB] = await Promise.all([
      prismaA.$queryRaw<
        Array<{ db: string; usr: string; port: number; addr: string; pid: number }>
      >`SELECT current_database() AS db, current_user AS usr, inet_server_port()::int AS port, inet_server_addr()::text AS addr, pg_backend_pid()::int AS pid`,
      prismaB.$queryRaw<
        Array<{ db: string; usr: string; port: number; addr: string; pid: number }>
      >`SELECT current_database() AS db, current_user AS usr, inet_server_port()::int AS port, inet_server_addr()::text AS addr, pg_backend_pid()::int AS pid`,
    ]);
    const infoA = idRowsA[0];
    const infoB = idRowsB[0];
    if (!infoA || !infoB) throw new Error('Failed to verify PostgreSQL backend identity');
    expect(infoA.db).toBe(target.databaseName);
    expect(infoA.usr).toBe(target.username);
    expect(infoA.port).toBe(target.port);
    expect(infoA.addr).toContain('127.0.0.1');
    expect(infoB.db).toBe(target.databaseName);
    expect(infoB.usr).toBe(target.username);
    expect(infoB.port).toBe(target.port);
    expect(infoB.addr).toContain('127.0.0.1');
    expect(infoA.pid).not.toBe(infoB.pid);

    const existingPhones = await prismaA.user.findMany({ select: { phone: true } });
    for (const row of existingPhones) usedPhones.add(row.phone);

    // Snapshot pre-test DB state (no rows created yet)
    preCounts = await readTableCounts(prismaB);
    preDigest = await readPreExistingDigest(prismaB, {
      payments: [],
      txs: [],
      wallets: [],
      assignments: [],
    });

    process.stdout.write(
      `[P9A1-PG-VERIFY-INIT] runId=${runId} pidA=${infoA.pid} pidB=${infoB.pid} db=${infoA.db} usr=${infoA.usr} port=${infoA.port}\n`,
    );
  });

  afterAll(async () => {
    try {
      if (prismaB) {
        const postCounts = await readTableCounts(prismaB);

        // Identify ALL rows created during this run to prove ZERO pre-existing rows changed
        const runPayments = await prismaB.payment.findMany({
          where: {
            OR: [
              { id: { in: createdByRun.Payment } },
              { parentId: { in: [...createdByRun.Parent] } },
            ],
          },
          select: { id: true },
        });
        const runTxs = await prismaB.transaction.findMany({
          where: {
            OR: [
              { id: { in: createdByRun.Transaction } },
              { parentId: { in: [...createdByRun.Parent] } },
            ],
          },
          select: { id: true },
        });
        const runWallets = await prismaB.parentWallet.findMany({
          where: { parentId: { in: [...createdByRun.Parent] } },
          select: { id: true },
        });
        const runAssignments = await prismaB.serviceAssignment.findMany({
          where: { parentId: { in: [...createdByRun.Parent] } },
          select: { id: true },
        });

        const postPreExistingDigest = await readPreExistingDigest(prismaB, {
          payments: runPayments.map((r) => r.id),
          txs: runTxs.map((r) => r.id),
          wallets: runWallets.map((r) => r.id),
          assignments: runAssignments.map((r) => r.id),
        });

        expect(postPreExistingDigest).toEqual(preDigest);
        const deltas: Record<string, number> = {};
        for (const key of Object.keys(preCounts) as Array<keyof TableCountsSnapshot>) {
          deltas[key] = postCounts[key] - preCounts[key];
          expect(deltas[key]).toBeGreaterThanOrEqual(0);
        }

        process.stdout.write(
          `[P9A1-PG-VERIFY-SUMMARY] ${JSON.stringify(
            {
              runId,
              preCounts,
              postCounts,
              deltas,
              preExistingIntegrityPreserved: true,
              preDigest,
              postPreExistingDigest,
            },
            null,
            2,
          )}\n`,
        );
      }
    } finally {
      await prismaB?.onModuleDestroy();
      await app?.close();
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // E1: Normal billing cycle
  // ─────────────────────────────────────────────────────────────────
  it('E22: completes ten untimed sessions on credit, stops at capacity, and top-ups settle debt before creating balance without Redis/SMS', async () => {
    const s = await createSyntheticScenario({
      tag: 'E22', servicePrice: 15_000, totalSessions: 10, initialWalletNet: null, startTime: null,
    });
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);
    expect(s.appointments).toHaveLength(10);
    expect(await prismaB.transaction.count({ where: { parentId: s.parent } })).toBe(0);

    for (const [index, appointmentId] of s.appointments.entries()) {
      const response = await request(app.getHttpServer())
        .post(`/api/v1/appointments/${appointmentId}/attendance`)
        .set(authHeader(s.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e22-${runId}-${index}` })
        .expect(200);
      const body = response.body as HttpCommitResponse;
      expect(body.assignment.completedSessions).toBe(index + 1);
      expect(body.parentAccount).toMatchObject({ balance: 0, debt: (index + 1) * 15_000 });
      expect(body.appointment.startTime).toBeNull();
      expect(body.appointment.actualArrivalTime).toBeTruthy();
    }
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(-150_000n);
    expect(await prismaB.transaction.count({ where: { parentId: s.parent, type: TransactionType.SESSION_CHARGE } })).toBe(10);
    const completed = await prismaB.serviceAssignment.findUniqueOrThrow({ where: { id: s.assignment } });
    expect(completed).toMatchObject({ totalSessions: 10, completedSessions: 10, status: 'COMPLETED' });
    await request(app.getHttpServer()).post('/api/v1/appointments').set(authHeader(s.ownerToken))
      .send({ childId: s.child, assignmentId: s.assignment, date: '2027-09-01', startTime: null, idempotencyKey: `e22-full-${runId}` })
      .expect(409);
    expect(await prismaB.appointment.count({ where: { assignmentId: s.assignment } })).toBe(10);

    for (const [amount, balance, debt] of [[100_000, 0, 50_000], [70_000, 20_000, 0]]) {
      const paid = await request(app.getHttpServer()).post('/api/v1/payments/top-up').set(authHeader(s.ownerToken))
        .send({ parentId: s.parent, amount, method: 'CASH', idempotencyKey: `e22-pay-${runId}-${amount}` })
        .expect(201);
      expect(paid.body.parentAccount).toMatchObject({ balance, debt });
    }
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(20_000n);
    expect(await prismaB.notification.count({ where: { userId: s.parentUser } })).toBeGreaterThanOrEqual(10);
    expect(await prismaB.outboxEvent.count({ where: { payload: { path: ['parentId'], equals: s.parent } } })).toBe(0);
  });

  it('E1: UNMARKED->PRESENT->ABSENT->PRESENT on real PG produces 2 out charges, 1 reversal, 1 active, completedSessions=1, wallet==ledger', async () => {
    const s = await createSyntheticScenario({
      tag: 'E1',
      servicePrice: 50_000,
      totalSessions: 3,
      initialWalletNet: 300_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    // 1. UNMARKED -> PRESENT (300k -> 250k)
    const r1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e1-1-${runId}` })
      .expect(200);
    const b1 = r1.body as HttpCommitResponse;
    expect(b1.parentAccount.net).toBe(250_000);
    expect(b1.assignment.completedSessions).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(250_000n);

    // 2. PRESENT -> ABSENT (250k -> 300k)
    const r2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: b1.appointment.version, idempotencyKey: `e1-2-${runId}` })
      .expect(200);
    const b2 = r2.body as HttpCommitResponse;
    expect(b2.parentAccount.net).toBe(300_000);
    expect(b2.assignment.completedSessions).toBe(0);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(300_000n);

    // 3. ABSENT -> PRESENT (300k -> 250k)
    const r3 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: b2.appointment.version, idempotencyKey: `e1-3-${runId}` })
      .expect(200);
    const b3 = r3.body as HttpCommitResponse;
    expect(b3.parentAccount.net).toBe(250_000);
    expect(b3.assignment.completedSessions).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(250_000n);

    const txs = await prismaB.transaction.findMany({
      where: { appointmentId: apptId, type: TransactionType.SESSION_CHARGE },
      include: { reversedBy: { select: { id: true } } },
    });
    const originals = txs.filter((t) => t.direction === TransactionDirection.OUT && t.reversesId === null);
    const reversals = txs.filter((t) => t.direction === TransactionDirection.IN && t.reversesId !== null);
    const active = originals.filter((t) => t.reversedBy.length === 0);
    expect(originals).toHaveLength(2);
    expect(reversals).toHaveLength(1);
    expect(active).toHaveLength(1);
  });

  // ─────────────────────────────────────────────────────────────────
  // E2: Legacy ABSENT + active charge (billingState=null)
  // ─────────────────────────────────────────────────────────────────
  it('E2: ABSENT + unreversed legacy SESSION_CHARGE (no billingState) rejects PRESENT with 409 LEGACY_CHARGE_EXISTS and 0 mutations', async () => {
    const s = await createSyntheticScenario({
      tag: 'E2',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    expectedAnomalyAppointments.push(apptId);

    // Set appointment to ABSENT/NO_SHOW + legacy unreversed SESSION_CHARGE with NO billingState
    await prismaA.appointment.update({
      where: { id: apptId },
      data: { status: AppointmentStatus.NO_SHOW, attendanceStatus: AttendanceStatus.ABSENT, version: 1 },
    });
    await prismaA.attendance.create({
      data: {
        appointmentId: apptId,
        childId: s.child,
        specialistId: s.ownerSpecialist,
        status: AttendanceStatus.ABSENT,
        date: new Date('2026-10-10T10:00:00Z'),
      },
    });
    await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptId,
        assignmentId: s.assignment,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: `P9a1[${runId}] E2 legacy unreversed charge`,
        idempotencyKey: `p9a1-e2-legacy-${runId}-${apptId}`,
      },
    });

    const errRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 1, idempotencyKey: `e2-present-${runId}` })
      .expect(409);
    expect((errRes.body as HttpErrorBody).code).toBe(DomainErrorCode.LEGACY_CHARGE_EXISTS);

    const [apptAfter, asgAfter, walletAfter, chargeCount] = await Promise.all([
      prismaB.appointment.findUniqueOrThrow({ where: { id: apptId }, select: { version: true, status: true } }),
      prismaB.serviceAssignment.findUniqueOrThrow({ where: { id: s.assignment }, select: { completedSessions: true } }),
      prismaB.parentWallet.findUniqueOrThrow({ where: { parentId: s.parent }, select: { netUZS: true } }),
      prismaB.transaction.count({ where: { appointmentId: apptId, type: TransactionType.SESSION_CHARGE } }),
    ]);
    expect(apptAfter.version).toBe(1);
    expect(apptAfter.status).toBe(AppointmentStatus.NO_SHOW);
    expect(asgAfter.completedSessions).toBe(0);
    expect(walletAfter.netUZS).toBe(200_000n);
    expect(chargeCount).toBe(1);
  });

  // ─────────────────────────────────────────────────────────────────
  // E3: Legacy PRESENT + missing billingState -> 409 BILLING_STATE_MISSING
  // ─────────────────────────────────────────────────────────────────
  it('E3: PRESENT + missing billingState rejects ABSENT with 409 BILLING_STATE_MISSING and preserves counter/wallet/version', async () => {
    const s = await createSyntheticScenario({
      tag: 'E3',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 150_000n,
    });
    const apptId = s.appointments[0]!;
    expectedAnomalyAppointments.push(apptId);

    await prismaA.appointment.update({
      where: { id: apptId },
      data: { status: AppointmentStatus.COMPLETED, attendanceStatus: AttendanceStatus.PRESENT, version: 1 },
    });
    await prismaA.attendance.create({
      data: {
        appointmentId: apptId,
        childId: s.child,
        specialistId: s.ownerSpecialist,
        status: AttendanceStatus.PRESENT,
        date: new Date('2026-10-10T10:00:00Z'),
      },
    });
    await prismaA.serviceAssignment.update({
      where: { id: s.assignment },
      data: { completedSessions: 1 },
    });

    const errRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e3-absent-${runId}` })
      .expect(409);
    expect((errRes.body as HttpErrorBody).code).toBe(DomainErrorCode.BILLING_STATE_MISSING);

    const [apptAfter, asgAfter, walletAfter] = await Promise.all([
      prismaB.appointment.findUniqueOrThrow({ where: { id: apptId }, select: { version: true, status: true } }),
      prismaB.serviceAssignment.findUniqueOrThrow({ where: { id: s.assignment }, select: { completedSessions: true } }),
      prismaB.parentWallet.findUniqueOrThrow({ where: { parentId: s.parent }, select: { netUZS: true } }),
    ]);
    expect(apptAfter.version).toBe(1);
    expect(apptAfter.status).toBe(AppointmentStatus.COMPLETED);
    expect(asgAfter.completedSessions).toBe(1);
    expect(walletAfter.netUZS).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E4: BillingState pointer & ledger mismatches on real DB + CHECK constraint verification
  // ─────────────────────────────────────────────────────────────────
  it('E4: rejects CHARGED/REVERSED/FREE pointer and ledger mismatches fail-closed without dropping DB constraints', async () => {
    const s = await createSyntheticScenario({
      tag: 'E4',
      servicePrice: 50_000,
      totalSessions: 4,
      initialWalletNet: 200_000n,
    });
    const [apptRevPtr, apptWrongOwner, apptReversedWithCharge, apptFreeWithCharge] = s.appointments;
    expect(apptRevPtr && apptWrongOwner && apptReversedWithCharge && apptFreeWithCharge).toBeTruthy();
    expectedAnomalyAppointments.push(
      apptRevPtr!,
      apptWrongOwner!,
      apptReversedWithCharge!,
      apptFreeWithCharge!,
    );

    // 4a. DB CHECK constraint rejects invalid CHARGED row with null activeChargeTransactionId
    await expect(
      prismaA.appointmentBillingState.create({
        data: {
          appointmentId: apptRevPtr!,
          status: AppointmentBillingStatus.CHARGED,
          activeChargeTransactionId: null,
          chargedAmount: 50_000,
        },
      }),
    ).rejects.toThrow();

    // 4b. CHARGED pointing to an already-reversed transaction on PRESENT -> ABSENT
    const origTx = await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptRevPtr!,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: `P9a1[${runId}] E4a orig`,
      },
    });
    await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptRevPtr!,
        reversesId: origTx.id,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.IN,
        amount: 50_000,
        description: `P9a1[${runId}] E4a rev`,
      },
    });
    await prismaA.appointmentBillingState.create({
      data: {
        appointmentId: apptRevPtr!,
        status: AppointmentBillingStatus.CHARGED,
        activeChargeTransactionId: origTx.id,
        chargedAmount: 50_000,
      },
    });
    await prismaA.appointment.update({
      where: { id: apptRevPtr! },
      data: { status: AppointmentStatus.COMPLETED, attendanceStatus: AttendanceStatus.PRESENT, version: 1 },
    });
    await prismaA.serviceAssignment.update({
      where: { id: s.assignment },
      data: { completedSessions: 2 },
    });

    const r4b = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptRevPtr!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e4b-${runId}` })
      .expect(409);
    expect((r4b.body as HttpErrorBody).code).toBe(DomainErrorCode.BILLING_STATE_INCONSISTENT);

    // 4c. CHARGED pointing to another appointment's transaction -> 409 BILLING_STATE_INCONSISTENT
    const foreignApptTx = await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptRevPtr!, // different appointment than apptWrongOwner
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: `P9a1[${runId}] E4c foreign appt tx`,
      },
    });
    await prismaA.appointmentBillingState.create({
      data: {
        appointmentId: apptWrongOwner!,
        status: AppointmentBillingStatus.CHARGED,
        activeChargeTransactionId: foreignApptTx.id,
        chargedAmount: 50_000,
      },
    });
    await prismaA.appointment.update({
      where: { id: apptWrongOwner! },
      data: { status: AppointmentStatus.COMPLETED, attendanceStatus: AttendanceStatus.PRESENT, version: 1 },
    });

    const r4c = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptWrongOwner!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e4c-${runId}` })
      .expect(409);
    expect((r4c.body as HttpErrorBody).code).toBe(DomainErrorCode.BILLING_STATE_INCONSISTENT);

    // 4d. REVERSED state with stray unreversed SESSION_CHARGE on ABSENT -> PRESENT -> 409 BILLING_STATE_INCONSISTENT
    await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptReversedWithCharge!,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: `P9a1[${runId}] E4d stray`,
      },
    });
    await prismaA.appointmentBillingState.create({
      data: {
        appointmentId: apptReversedWithCharge!,
        status: AppointmentBillingStatus.REVERSED,
        activeChargeTransactionId: null,
        chargedAmount: null,
      },
    });
    await prismaA.appointment.update({
      where: { id: apptReversedWithCharge! },
      data: { status: AppointmentStatus.NO_SHOW, attendanceStatus: AttendanceStatus.ABSENT, version: 1 },
    });
    const r4d = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptReversedWithCharge!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 1, idempotencyKey: `e4d-${runId}` })
      .expect(409);
    expect((r4d.body as HttpErrorBody).code).toBe(DomainErrorCode.BILLING_STATE_INCONSISTENT);

    // 4e. FREE state with stray unreversed charge on PRESENT -> ABSENT -> 409 BILLING_STATE_INCONSISTENT
    await prismaA.transaction.create({
      data: {
        parentId: s.parent,
        childId: s.child,
        appointmentId: apptFreeWithCharge!,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: `P9a1[${runId}] E4e stray free`,
      },
    });
    await prismaA.appointmentBillingState.create({
      data: {
        appointmentId: apptFreeWithCharge!,
        status: AppointmentBillingStatus.FREE,
        activeChargeTransactionId: null,
        chargedAmount: 0,
      },
    });
    await prismaA.appointment.update({
      where: { id: apptFreeWithCharge! },
      data: { status: AppointmentStatus.COMPLETED, attendanceStatus: AttendanceStatus.PRESENT, version: 1 },
    });
    const r4e = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptFreeWithCharge!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e4e-${runId}` })
      .expect(409);
    expect((r4e.body as HttpErrorBody).code).toBe(DomainErrorCode.BILLING_STATE_INCONSISTENT);

    // Ensure ZERO assignment completedSessions mutations happened across all 4 fail-closed calls
    const asgAfter = await prismaB.serviceAssignment.findUniqueOrThrow({
      where: { id: s.assignment },
      select: { completedSessions: true },
    });
    expect(asgAfter.completedSessions).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────
  // E5: Concurrent CANCELLED vs PRESENT (Interleaving A, Interleaving B, Blind Race)
  // ─────────────────────────────────────────────────────────────────
  it('E5 Interleaving A: Attendance acquires 3_appointment first -> Cancellation blocks on PG lock -> fails 409 ATTENDANCE_ALREADY_COMMITTED', async () => {
    const s = await createSyntheticScenario({
      tag: 'E5A',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    let markInCommitTx: () => void = () => undefined;
    const inCommitTx = new Promise<void>((r) => {
      markInCommitTx = r;
    });
    let releaseCommitTx: () => void = () => undefined;
    const commitGate = new Promise<void>((r) => {
      releaseCommitTx = r;
    });

    const origCreate = notificationsA.create.bind(notificationsA);
    const spy = jest.spyOn(notificationsA, 'create').mockImplementationOnce(async (input, tx) => {
      markInCommitTx();
      await commitGate;
      spy.mockRestore();
      return origCreate(input, tx);
    });

    const commitPromise = request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e5a-commit-${runId}` })
      .then((res) => res);

    await inCommitTx;

    let cancelSettled = false;
    try {
      const cancelPromise = appointmentsB
        .updateStatus(apptId, AppointmentStatus.CANCELLED, s.ownerActor)
        .then(
          (val) => {
            cancelSettled = true;
            return { ok: true as const, val };
          },
          (err: unknown) => {
            cancelSettled = true;
            return { ok: false as const, err };
          },
        );

      await delayMs(120);
      expect(cancelSettled).toBe(false); // genuinely blocked inside PG on pg_advisory_xact_lock

      releaseCommitTx();
      const [commitRes, cancelOutcome] = await Promise.all([commitPromise, cancelPromise]);
      expect(commitRes.status).toBe(200);
      expect(cancelOutcome.ok).toBe(false);
      if (!cancelOutcome.ok) {
        expect(cancelOutcome.err).toMatchObject({
          status: 409,
          response: expect.objectContaining({ code: DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED }),
        });
      }
    } finally {
      spy.mockRestore();
      releaseCommitTx();
    }

    const [apptRow, activeCharges] = await Promise.all([
      prismaB.appointment.findUniqueOrThrow({
        where: { id: apptId },
        select: { status: true, attendanceStatus: true },
      }),
      prismaB.transaction.count({
        where: {
          appointmentId: apptId,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          reversesId: null,
          reversedBy: { none: {} },
        },
      }),
    ]);
    expect(apptRow.status).toBe(AppointmentStatus.COMPLETED);
    expect(apptRow.attendanceStatus).toBe(AttendanceStatus.PRESENT);
    expect(activeCharges).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  it('E5 Interleaving B: Cancellation acquires 3_appointment first -> Attendance blocks on PG lock -> fails 409 APPOINTMENT_CANCELLED', async () => {
    const s = await createSyntheticScenario({
      tag: 'E5B',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const barrier = wrapNextTxBeforeCommit(prismaA);
    const idempotencyGated = new IdempotencyService(barrier.prisma);
    const schedulingGated = new AppointmentSchedulingService(barrier.prisma);
    const appointmentsGated = new AppointmentsService(barrier.prisma, schedulingGated, idempotencyGated);

    const cancelPromise = appointmentsGated.updateStatus(
      apptId,
      AppointmentStatus.CANCELLED,
      s.ownerActor,
    );
    await barrier.enteredBeforeCommit;

    let commitSettled = false;
    const commitPromise = attendanceCommitB
      .commit(
        apptId,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e5b-commit-${runId}` },
        s.ownerActor,
      )
      .then(
        (val) => {
          commitSettled = true;
          return { ok: true as const, val };
        },
        (err: unknown) => {
          commitSettled = true;
          return { ok: false as const, err };
        },
      );

    await delayMs(120);
    expect(commitSettled).toBe(false); // Connection B genuinely waiting on PG advisory lock

    barrier.releaseCommit();
    const [cancelledAppt, commitOutcome] = await Promise.all([cancelPromise, commitPromise]);
    expect(cancelledAppt.status).toBe(AppointmentStatus.CANCELLED);
    expect(commitOutcome.ok).toBe(false);
    if (!commitOutcome.ok) {
      expect(commitOutcome.err).toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: DomainErrorCode.APPOINTMENT_CANCELLED }),
      });
    }

    const [apptRow, activeCharges, asgRow] = await Promise.all([
      prismaB.appointment.findUniqueOrThrow({
        where: { id: apptId },
        select: { status: true, attendanceStatus: true },
      }),
      prismaB.transaction.count({
        where: {
          appointmentId: apptId,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          reversesId: null,
          reversedBy: { none: {} },
        },
      }),
      prismaB.serviceAssignment.findUniqueOrThrow({
        where: { id: s.assignment },
        select: { completedSessions: true },
      }),
    ]);
    expect(apptRow.status).toBe(AppointmentStatus.CANCELLED);
    expect(apptRow.attendanceStatus).toBeNull();
    expect(activeCharges).toBe(0);
    expect(asgRow.completedSessions).toBe(0);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(200_000n);
  });

  it('E5 Blind parallel race across 2 independent PG connections never yields CANCELLED + active charge', async () => {
    const s = await createSyntheticScenario({
      tag: 'E5C',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const [resCommit, resCancel] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptId}/attendance`)
        .set(authHeader(s.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e5c-race-${runId}` }),
      appointmentsB
        .updateStatus(apptId, AppointmentStatus.CANCELLED, s.ownerActor)
        .then(
          (val) => ({ status: 200, val }),
          (err: { status?: number }) => ({ status: err.status ?? 500 }),
        ),
    ]);

    const sorted = [resCommit.status, resCancel.status].sort((a, b) => a - b);
    expect(sorted).toEqual([200, 409]);

    const [apptRow, activeCharges] = await Promise.all([
      prismaB.appointment.findUniqueOrThrow({
        where: { id: apptId },
        select: { status: true, attendanceStatus: true },
      }),
      prismaB.transaction.count({
        where: {
          appointmentId: apptId,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          reversesId: null,
          reversedBy: { none: {} },
        },
      }),
    ]);

    if (apptRow.status === AppointmentStatus.CANCELLED) {
      expect(apptRow.attendanceStatus).toBeNull();
      expect(activeCharges).toBe(0);
      expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(200_000n);
    } else {
      expect(apptRow.status).toBe(AppointmentStatus.COMPLETED);
      expect(apptRow.attendanceStatus).toBe(AttendanceStatus.PRESENT);
      expect(activeCharges).toBe(1);
      expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // E6: Concurrent duplicate attendance (same key & different keys) across 2 PG connections
  // ─────────────────────────────────────────────────────────────────
  it('E6: two independent PG connections racing on PRESENT produce exactly 1 active charge and +1 counter (same key & distinct keys)', async () => {
    // Part A: Same idempotencyKey across Connection A and Connection B
    const sSame = await createSyntheticScenario({
      tag: 'E6A',
      servicePrice: 50_000,
      totalSessions: 3,
      initialWalletNet: 200_000n,
    });
    const apptSame = sSame.appointments[0]!;
    cleanParentIds.push(sSame.parent);
    cleanAssignmentIds.push(sSame.assignment);
    cleanAppointmentIds.push(...sSame.appointments);

    const sameKey = `e6-same-key-${runId}`;
    const [rSameA, rSameB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptSame}/attendance`)
        .set(authHeader(sSame.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: sameKey }),
      attendanceCommitB
        .commit(
          apptSame,
          { status: 'PRESENT', expectedVersion: 0, idempotencyKey: sameKey },
          sSame.ownerActor,
        )
        .then(
          (val) => ({ status: 200, val }),
          (err: { status?: number }) => ({ status: err.status ?? 500 }),
        ),
    ]);
    expect([rSameA.status, rSameB.status]).toContain(200);
    // Replay on either connection guarantees idempotent success
    const settledReplay = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptSame}/attendance`)
      .set(authHeader(sSame.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: sameKey })
      .expect(200);
    expect((settledReplay.body as HttpCommitResponse).assignment.completedSessions).toBe(1);
    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptSame, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, sSame.parent)).toBe(150_000n);

    // Part B: Different idempotencyKeys racing on same appointment
    const sDiff = await createSyntheticScenario({
      tag: 'E6B',
      servicePrice: 50_000,
      totalSessions: 3,
      initialWalletNet: 200_000n,
    });
    const apptDiff = sDiff.appointments[0]!;
    cleanParentIds.push(sDiff.parent);
    cleanAssignmentIds.push(sDiff.assignment);
    cleanAppointmentIds.push(...sDiff.appointments);

    const [rDiffA, rDiffB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptDiff}/attendance`)
        .set(authHeader(sDiff.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e6b-1-${runId}` }),
      attendanceCommitB
        .commit(
          apptDiff,
          { status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e6b-2-${runId}` },
          sDiff.ownerActor,
        )
        .then(
          (val) => ({ status: 200, val }),
          (err: { status?: number; response?: { code?: string } }) => ({
            status: err.status ?? 500,
            code: err.response?.code,
          }),
        ),
    ]);
    expect([rDiffA.status, rDiffB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const asgDiff = await prismaB.serviceAssignment.findUniqueOrThrow({
      where: { id: sDiff.assignment },
      select: { completedSessions: true },
    });
    expect(asgDiff.completedSessions).toBe(1);
    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptDiff, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, sDiff.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E7: Concurrent shared family wallet (2 siblings + top-up)
  // ─────────────────────────────────────────────────────────────────
  it('E7: parallel charge A (50k) + charge B (70k) + top-up (200k) on 0 UZS family wallet -> exact 80k without lost update', async () => {
    const sA = await createSyntheticScenario({
      tag: 'E7A',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: null, // starts at 0 (no wallet row yet!)
      startDate: '2027-07-07',
      startTime: '09:00',
    });
    cleanParentIds.push(sA.parent);
    cleanAssignmentIds.push(sA.assignment);
    cleanAppointmentIds.push(...sA.appointments);

    // Create second child & second service (70k) linked to the SAME Parent wallet
    const childBId = randomUUID();
    const serviceBId = randomUUID();
    await prismaA.child.create({
      data: {
        id: childBId,
        firstName: 'Madina-E7B',
        lastName: runId.slice(-6),
        birthDate: new Date('2022-02-02T00:00:00.000Z'),
        gender: Gender.FEMALE,
        parents: {
          create: { parentId: sA.parent, relationship: 'Mother', isPrimary: true },
        },
      },
    });
    createdByRun.Child.push(childBId);
    createdByRun.ChildParent.push(`${childBId}:${sA.parent}`);

    await prismaA.service.create({
      data: {
        id: serviceBId,
        name: `P9a1[${runId}] Service E7B`,
        durationMinutes: 45,
        price: 70_000,
        status: ServiceStatus.ACTIVE,
      },
    });
    createdByRun.Service.push(serviceBId);

    const asgBRes = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(authHeader(sA.ownerToken))
      .send({
        childId: childBId,
        serviceId: serviceBId,
        totalSessions: 1,
        startDate: '2027-07-08',
        workingDays: [4],
        startTime: '11:00',
        idempotencyKey: `e7-asg-b-${runId}`,
      })
      .expect(201);
    const asgBId = (asgBRes.body as { id: string }).id;
    cleanAssignmentIds.push(asgBId);
    const apptB = await prismaB.appointment.findFirstOrThrow({
      where: { assignmentId: asgBId },
      select: { id: true },
    });
    cleanAppointmentIds.push(apptB.id);

    const [topUpRes, chargeARes, chargeBRes] = await Promise.all([
      financeB.topUpWallet(
        {
          parentId: sA.parent,
          amount: 200_000,
          method: PaymentMethod.CASH,
          idempotencyKey: `e7-topup-${runId}`,
        },
        sA.ownerActor,
      ),
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${sA.appointments[0]!}/attendance`)
        .set(authHeader(sA.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e7-ch-a-${runId}` }),
      attendanceCommitB.commit(
        apptB.id,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e7-ch-b-${runId}` },
        sA.ownerActor,
      ),
    ]);

    expect(topUpRes.payment.amount).toBe(200_000);
    expect(chargeARes.status).toBe(200);
    expect(chargeBRes.appointment.status).toBe(AppointmentStatus.COMPLETED);
    expect(await expectWalletEqualsLedger(prismaB, sA.parent)).toBe(80_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E8, E9, E10: Replay, Key Conflict, Stale Version
  // ─────────────────────────────────────────────────────────────────
  it('E8/E9/E10: committed replay returns identical response; same key + different payload -> 409; stale expectedVersion -> 409', async () => {
    const s = await createSyntheticScenario({
      tag: 'E8910',
      servicePrice: 50_000,
      totalSessions: 3,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const k1 = `e8-key-${runId}`;
    const first = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Initial', expectedVersion: 0, idempotencyKey: k1 })
      .expect(200);

    // E8: identical replay
    const replay = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Initial', expectedVersion: 0, idempotencyKey: k1 })
      .expect(200);
    expect(replay.body).toEqual(first.body);
    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptId, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(1);

    // E9: same key, different payload
    const conflict = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', note: 'Different', expectedVersion: 0, idempotencyKey: k1 })
      .expect(409);
    expect((conflict.body as HttpErrorBody).code).toBe(DomainErrorCode.IDEMPOTENCY_KEY_CONFLICT);

    // E10: stale expectedVersion (now version=1, send expectedVersion=0 with new key)
    const stale = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 0, idempotencyKey: `e10-stale-${runId}` })
      .expect(409);
    expect((stale.body as HttpErrorBody).code).toBe(DomainErrorCode.VERSION_CONFLICT);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E11: Note-only update & legacy missing billingState note-only policy
  // ─────────────────────────────────────────────────────────────────
  it('E11: note-only update preserves wallet, counter, active charge, and arrival; legacy PRESENT without billingState also permits note update without charge', async () => {
    const s = await createSyntheticScenario({
      tag: 'E11',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const [apptNormal, apptLegacyNote] = s.appointments;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    expectedAnomalyAppointments.push(apptLegacyNote!);

    const r1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptNormal!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Keldi 1', expectedVersion: 0, idempotencyKey: `e11-1-${runId}` })
      .expect(200);
    const b1 = r1.body as HttpCommitResponse;

    const r2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptNormal!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Izoh yangilandi',
        expectedVersion: b1.appointment.version,
        idempotencyKey: `e11-2-${runId}`,
      })
      .expect(200);
    const b2 = r2.body as HttpCommitResponse;
    expect(b2.appointment.actualArrivalTime).toBe(b1.appointment.actualArrivalTime);
    expect(b2.assignment.completedSessions).toBe(1);
    expect(b2.attendance.note).toBe('Izoh yangilandi');
    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptNormal!, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(1);

    // Legacy PRESENT without billingState -> PRESENT -> PRESENT note-only policy preserves state cleanly
    const legacyArrival = new Date('2026-09-15T06:12:00.000Z');
    await prismaA.appointment.update({
      where: { id: apptLegacyNote! },
      data: {
        status: AppointmentStatus.COMPLETED,
        attendanceStatus: AttendanceStatus.PRESENT,
        actualArrivalTime: legacyArrival,
        version: 1,
      },
    });
    await prismaA.attendance.create({
      data: {
        appointmentId: apptLegacyNote!,
        childId: s.child,
        specialistId: s.ownerSpecialist,
        status: AttendanceStatus.PRESENT,
        note: 'Legacy old',
        date: legacyArrival,
      },
    });
    await prismaA.serviceAssignment.update({
      where: { id: s.assignment },
      data: { completedSessions: 2 },
    });

    const rLegNote = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptLegacyNote!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Legacy note fixed', expectedVersion: 1, idempotencyKey: `e11-leg-${runId}` })
      .expect(200);
    const bLeg = rLegNote.body as HttpCommitResponse;
    expect(bLeg.attendance.note).toBe('Legacy note fixed');
    expect(bLeg.appointment.actualArrivalTime).toBe(legacyArrival.toISOString());
    expect(bLeg.assignment.completedSessions).toBe(2);
    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptLegacyNote!, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(0);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E12: First arrival semantics
  // ─────────────────────────────────────────────────────────────────
  it('E12: first arrival captured on first PRESENT, preserved across UNMARKED->ABSENT->PRESENT, PRESENT->ABSENT->PRESENT, note-only, and replay', async () => {
    const s = await createSyntheticScenario({
      tag: 'E12',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const [apptA, apptB] = s.appointments;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    // Case 1: UNMARKED -> PRESENT -> ABSENT -> PRESENT -> PRESENT (note-only) -> Replay
    const beforeA = Date.now();
    const resA1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e12-a1-${runId}` })
      .expect(200);
    const afterA = Date.now();
    const firstArrival = (resA1.body as HttpCommitResponse).appointment.actualArrivalTime;
    expect(firstArrival).not.toBeNull();
    const firstMs = new Date(firstArrival!).getTime();
    expect(firstMs).toBeGreaterThanOrEqual(beforeA - 5000);
    expect(firstMs).toBeLessThanOrEqual(afterA + 5000);

    const resA2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e12-a2-${runId}` })
      .expect(200);
    expect((resA2.body as HttpCommitResponse).appointment.actualArrivalTime).toBeNull();

    await delayMs(25);
    const resA3 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 2, idempotencyKey: `e12-a3-${runId}` })
      .expect(200);
    expect((resA3.body as HttpCommitResponse).appointment.actualArrivalTime).toBe(firstArrival);

    const noteKey = `e12-a4-${runId}`;
    const resA4 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Note check', expectedVersion: 3, idempotencyKey: noteKey })
      .expect(200);
    expect((resA4.body as HttpCommitResponse).appointment.actualArrivalTime).toBe(firstArrival);

    const resA5 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', note: 'Note check', expectedVersion: 3, idempotencyKey: noteKey })
      .expect(200);
    expect(resA5.body).toEqual(resA4.body);

    // Case 2: UNMARKED -> ABSENT (no arrival) -> PRESENT (arrival set on first PRESENT)
    const resB1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptB!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 0, idempotencyKey: `e12-b1-${runId}` })
      .expect(200);
    expect((resB1.body as HttpCommitResponse).appointment.actualArrivalTime).toBeNull();

    const beforeB = Date.now();
    const resB2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptB!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 1, idempotencyKey: `e12-b2-${runId}` })
      .expect(200);
    const afterB = Date.now();
    const arrivalB = (resB2.body as HttpCommitResponse).appointment.actualArrivalTime;
    expect(arrivalB).not.toBeNull();
    expect(new Date(arrivalB!).getTime()).toBeGreaterThanOrEqual(beforeB - 5000);
    expect(new Date(arrivalB!).getTime()).toBeLessThanOrEqual(afterB + 5000);
  });

  // ─────────────────────────────────────────────────────────────────
  // E13: Free service (priceSnapshot = 0)
  // ─────────────────────────────────────────────────────────────────
  it('E13: free service PRESENT->ABSENT->PRESENT writes 0 Transaction rows and tracks FREE->UNBILLED->FREE + counter cleanly', async () => {
    const s = await createSyntheticScenario({
      tag: 'E13',
      servicePrice: 0,
      totalSessions: 2,
      initialWalletNet: null,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const r1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e13-1-${runId}` })
      .expect(200);
    expect((r1.body as HttpCommitResponse).assignment.completedSessions).toBe(1);

    const r2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e13-2-${runId}` })
      .expect(200);
    expect((r2.body as HttpCommitResponse).assignment.completedSessions).toBe(0);

    const r3 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 2, idempotencyKey: `e13-3-${runId}` })
      .expect(200);
    expect((r3.body as HttpCommitResponse).assignment.completedSessions).toBe(1);

    const [txCount, billingState] = await Promise.all([
      prismaB.transaction.count({ where: { appointmentId: apptId } }),
      prismaB.appointmentBillingState.findUniqueOrThrow({
        where: { appointmentId: apptId },
        select: { status: true, chargedAmount: true, activeChargeTransactionId: true },
      }),
    ]);
    expect(txCount).toBe(0);
    expect(billingState.status).toBe(AppointmentBillingStatus.FREE);
    expect(billingState.chargedAmount).toBe(0);
    expect(billingState.activeChargeTransactionId).toBeNull();
  });

  // ─────────────────────────────────────────────────────────────────
  // E14: Price snapshot immutability
  // ─────────────────────────────────────────────────────────────────
  it('E14: mutating catalog Service.price after assignment creation does not affect charge amount on commit', async () => {
    const s = await createSyntheticScenario({
      tag: 'E14',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    await prismaA.service.update({
      where: { id: s.service },
      data: { price: 250_000 },
    });

    const r = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${s.appointments[0]!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e14-${runId}` })
      .expect(200);
    expect((r.body as HttpCommitResponse).parentAccount.net).toBe(150_000);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E15: REAL TRANSACTION ROLLBACK across all 9 tables + clean retry
  // ─────────────────────────────────────────────────────────────────
  it('E15: deterministic mid-tx fault rolls back ALL 9 PostgreSQL tables with zero stuck IN_PROGRESS idempotency rows and allows clean retry', async () => {
    const s = await createSyntheticScenario({
      tag: 'E15',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const faultKey = `e15-fault-${runId}`;
    const snapBefore = async () => ({
      appt: await prismaB.appointment.findUniqueOrThrow({
        where: { id: apptId },
        select: { status: true, attendanceStatus: true, actualArrivalTime: true, version: true },
      }),
      attCount: await prismaB.attendance.count({ where: { appointmentId: apptId } }),
      asg: await prismaB.serviceAssignment.findUniqueOrThrow({
        where: { id: s.assignment },
        select: { completedSessions: true, version: true, status: true },
      }),
      wallet: await prismaB.parentWallet.findUniqueOrThrow({
        where: { parentId: s.parent },
        select: { netUZS: true, version: true },
      }),
      txCount: await prismaB.transaction.count({ where: { appointmentId: apptId } }),
      billingCount: await prismaB.appointmentBillingState.count({ where: { appointmentId: apptId } }),
      idemCount: await prismaB.idempotencyOperation.count({
        where: { scope: `user:${s.ownerUser}`, operationType: 'COMMIT_ATTENDANCE', clientKey: faultKey },
      }),
      activityCount: await prismaB.activityLog.count({
        where: { entity: 'Appointment', entityId: apptId, action: 'ATTENDANCE_COMMITTED' },
      }),
      notifCount: await prismaB.notification.count({
        where: { userId: s.parentUser, relatedEntity: 'Appointment', relatedEntityId: apptId },
      }),
    });

    const beforeState = await snapBefore();

    // Inject fault inside NotificationsService.create AFTER all 8 domain writes execute inside PG Serializable tx
    jest
      .spyOn(notificationsA, 'create')
      .mockRejectedValueOnce(new Error('P9A1_FAULT_INJECTION_MID_TX'));

    const failRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: faultKey });
    expect(failRes.status).toBe(500);

    // Independent prismaB verification: ALL 9 tables identical to before fault
    const afterFaultState = await snapBefore();
    expect(afterFaultState).toEqual(beforeState);
    expect(afterFaultState.idemCount).toBe(0); // NO stuck IN_PROGRESS row!

    // Retrying with exact same key after transient failure commits atomically
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: faultKey })
      .expect(200);
    expect((retryRes.body as HttpCommitResponse).parentAccount.net).toBe(150_000);
    expect((retryRes.body as HttpCommitResponse).assignment.completedSessions).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E17: Refund vs Reversal separation
  // ─────────────────────────────────────────────────────────────────
  it('E17: partial refunds enforce REFUND_LIMIT_EXCEEDED without counting SESSION_CHARGE reversals as Payment refunds', async () => {
    const s = await createSyntheticScenario({
      tag: 'E17',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: null,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    // Top-up 100k via API
    const topUp = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(authHeader(s.ownerToken))
      .send({
        parentId: s.parent,
        amount: 100_000,
        method: PaymentMethod.CASH,
        idempotencyKey: `e17-topup-${runId}`,
      })
      .expect(201);
    const paymentId = (topUp.body as { payment: { id: string } }).payment.id;
    cleanPaymentIds.push(paymentId);

    // Charge 50k then reverse 50k via attendance -> net stays 100k
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `e17-p-${runId}` })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `e17-a-${runId}` })
      .expect(200);

    // Partial refund 40k succeeds (payment limit still 100k, reversal did not eat refund cap)
    await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(authHeader(s.ownerToken))
      .send({ amount: 40_000, idempotencyKey: `e17-ref1-${runId}` })
      .expect(201);

    // 70k exceeds remaining 60k -> 400 REFUND_LIMIT_EXCEEDED
    const overErr = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(authHeader(s.ownerToken))
      .send({ amount: 70_000, idempotencyKey: `e17-ref-over-${runId}` })
      .expect(400);
    expect((overErr.body as HttpErrorBody).code).toBe(DomainErrorCode.REFUND_LIMIT_EXCEEDED);

    // Exact remaining 60k succeeds -> wallet reaches 0
    await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(authHeader(s.ownerToken))
      .send({ amount: 60_000, idempotencyKey: `e17-ref2-${runId}` })
      .expect(201);

    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(0n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E18: NEW SESSION IDEMPOTENCY REPLAY + Auth/Session/Role Guard Chain
  // ─────────────────────────────────────────────────────────────────
  it('E18: replays committed response across a new valid session for same user; rejects revoked session (401), other owner, and PARENT role (403)', async () => {
    const s = await createSyntheticScenario({
      tag: 'E18',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
    });
    const apptId = s.appointments[0]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    const idemKey = `e18-replay-${runId}`;
    const res1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: idemKey })
      .expect(200);

    // New valid UserSession for the same owner user
    const session2Id = randomUUID();
    await prismaA.userSession.create({
      data: {
        id: session2Id,
        userId: s.ownerUser,
        refreshTokenHash: `rt-${runId}-${session2Id}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    createdByRun.UserSession.push(session2Id);
    const tokenSession2 = await signSessionToken(s.ownerUser, session2Id, Role.SUPER_ADMIN, 0);

    const res2 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(tokenSession2))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: idemKey })
      .expect(200);
    expect(res2.body).toEqual(res1.body);

    // Another active ADMIN+Specialist actor cannot obtain owner1's committed replay
    const sOtherOwner = await createSyntheticScenario({
      tag: 'E18OTHER',
      servicePrice: 50_000,
      totalSessions: 1,
      initialWalletNet: null,
      createAssignmentViaHttp: false,
    });
    const otherOwnerRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(sOtherOwner.ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: idemKey })
      .expect(409);
    expect((otherOwnerRes.body as HttpErrorBody).code).toBe(DomainErrorCode.VERSION_CONFLICT);

    // PARENT role is rejected with 403 even with same key
    const parentSess = randomUUID();
    await prismaA.userSession.create({
      data: {
        id: parentSess,
        userId: s.parentUser,
        refreshTokenHash: `rt-${runId}-${parentSess}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    createdByRun.UserSession.push(parentSess);
    const parentToken = await signSessionToken(s.parentUser, parentSess, Role.PARENT, 0);
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(parentToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: idemKey })
      .expect(403);

    // Revoke session2 -> replay rejected 401
    await prismaA.userSession.update({
      where: { id: session2Id },
      data: { revokedAt: new Date() },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptId}/attendance`)
      .set(authHeader(tokenSession2))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: idemKey })
      .expect(401);

    expect(
      await prismaB.transaction.count({
        where: { appointmentId: apptId, type: TransactionType.SESSION_CHARGE },
      }),
    ).toBe(1);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(150_000n);
  });

  // ─────────────────────────────────────────────────────────────────
  // E19: Reschedule vs Attendance vs Capacity (parallel across 2 PG connections)
  // ─────────────────────────────────────────────────────────────────
  it('E19: concurrent ABSENT->PRESENT vs replacement reschedule enforces single slot capacity via unified canonical locks', async () => {
    const s = await createSyntheticScenario({
      tag: 'E19',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 200_000n,
      startTime: null,
    });
    const [apptAbsent] = s.appointments;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    // Mark apptAbsent as ABSENT (pending left: 1, completed: 0, total: 2 -> 1 capacity slot remains!)
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptAbsent!}/attendance`)
      .set(authHeader(s.ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 0, idempotencyKey: `e19-abs-${runId}` })
      .expect(200);

    // Race A: ABSENT -> PRESENT on apptAbsent (consumes remaining slot) vs B: create replacement for apptAbsent
    const [commitRes, reschedOutcome] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptAbsent!}/attendance`)
        .set(authHeader(s.ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 1, idempotencyKey: `e19-pres-${runId}` }),
      appointmentsB
        .create(
          {
            childId: s.child,
            assignmentId: s.assignment,
            date: '2027-07-20',
            startTime: null,
            rescheduledFrom: apptAbsent!,
            idempotencyKey: `e19-resch-${runId}`,
          },
          s.ownerActor,
        )
        .then(
          (val) => ({ status: 201, id: val.id }),
          (err: { status?: number; response?: { code?: string } }) => ({
            status: err.status ?? 500,
            code: err.response?.code,
          }),
        ),
    ]);

    const sortedStatuses = [commitRes.status, reschedOutcome.status].sort((a, b) => a - b);
    expect([
      JSON.stringify([200, 409]),
      JSON.stringify([201, 409]),
    ]).toContain(JSON.stringify(sortedStatuses));

    const [asgAfter, pendingCount] = await Promise.all([
      prismaB.serviceAssignment.findUniqueOrThrow({
        where: { id: s.assignment },
        select: { completedSessions: true, totalSessions: true },
      }),
      prismaB.appointment.count({
        where: {
          assignmentId: s.assignment,
          status: { in: [AppointmentStatus.SCHEDULED, AppointmentStatus.CONFIRMED, AppointmentStatus.IN_PROGRESS] },
        },
      }),
    ]);
    expect(asgAfter.completedSessions + pendingCount).toBeLessThanOrEqual(asgAfter.totalSessions);
    expect(asgAfter.completedSessions + pendingCount).toBe(2);
    expect(await expectWalletEqualsLedger(prismaB, s.parent)).toBe(
      asgAfter.completedSessions === 1 ? 150_000n : 200_000n,
    );
  });

  // ─────────────────────────────────────────────────────────────────
  // E20: Cancellation vs New Reservation (capacity release + concurrent create)
  // ─────────────────────────────────────────────────────────────────
  it('E20: CANCELLED releases capacity cleanly and parallel POST /appointments permits exactly 1 new reservation', async () => {
    const s = await createSyntheticScenario({
      tag: 'E20',
      servicePrice: 50_000,
      totalSessions: 2,
      initialWalletNet: 100_000n,
      startDate: '2027-08-02',
      workingDays: [1, 3],
      startTime: '14:00',
    });
    const apptToCancel = s.appointments[1]!;
    cleanParentIds.push(s.parent);
    cleanAssignmentIds.push(s.assignment);
    cleanAppointmentIds.push(...s.appointments);

    // Quota is full (2/2) -> creating 3rd fails 409 ASSIGNMENT_CAPACITY_EXCEEDED
    const fullErr = await request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set(authHeader(s.ownerToken))
      .send({
        childId: s.child,
        assignmentId: s.assignment,
        date: '2027-08-09',
        startTime: '15:00',
        idempotencyKey: `e20-full-${runId}`,
      })
      .expect(409);
    expect((fullErr.body as HttpErrorBody).code).toBe(DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED);

    // Cancel apptToCancel -> frees 1 slot
    await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${apptToCancel}/status`)
      .set(authHeader(s.ownerToken))
      .send({ status: AppointmentStatus.CANCELLED })
      .expect(200);

    // Parallel POST /appointments across Connection A and Connection B for that 1 freed slot
    const [rBookA, rBookB] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(authHeader(s.ownerToken))
        .send({
          childId: s.child,
          assignmentId: s.assignment,
          date: '2027-08-11',
          startTime: '16:00',
          idempotencyKey: `e20-book-a-${runId}`,
        }),
      appointmentsB
        .create(
          {
            childId: s.child,
            assignmentId: s.assignment,
            date: '2027-08-13',
            startTime: '17:00',
            idempotencyKey: `e20-book-b-${runId}`,
          },
          s.ownerActor,
        )
        .then(
          (val) => ({ status: 201, id: val.id }),
          (err: { status?: number; response?: { code?: string } }) => ({
            status: err.status ?? 500,
            code: err.response?.code,
          }),
        ),
    ]);

    expect([rBookA.status, rBookB.status].sort((a, b) => a - b)).toEqual([201, 409]);

    const pendingAfter = await prismaB.appointment.count({
      where: {
        assignmentId: s.assignment,
        status: { in: [AppointmentStatus.SCHEDULED, AppointmentStatus.CONFIRMED, AppointmentStatus.IN_PROGRESS] },
      },
    });
    expect(pendingAfter).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────
  // E16: Read-only audit checks against runId clean & synthetic anomalous rows
  // ─────────────────────────────────────────────────────────────────
  it('E16: read-only audit detects synthetic E2/E3/E4 anomalies + E16 wallet mismatch/cold parent without modifying any DB row and reports 0 issues on clean E1/E6-E20 scenarios', async () => {
    // 1. Create one synthetic wallet mismatch parent & one cold wallet parent for E16
    const sMismatch = await createSyntheticScenario({
      tag: 'E16M',
      servicePrice: 50_000,
      totalSessions: 1,
      initialWalletNet: 100_000n,
      createAssignmentViaHttp: false,
    });
    e16MismatchParentId = sMismatch.parent;
    await prismaA.parentWallet.update({
      where: { parentId: sMismatch.parent },
      data: { netUZS: 777_777n },
    });

    const sCold = await createSyntheticScenario({
      tag: 'E16C',
      servicePrice: 50_000,
      totalSessions: 1,
      initialWalletNet: null,
      createAssignmentViaHttp: false,
    });
    e16ColdParentId = sCold.parent;
    await prismaA.transaction.create({
      data: {
        parentId: sCold.parent,
        type: TransactionType.ADJUSTMENT,
        direction: TransactionDirection.IN,
        amount: 25_000,
        description: `P9a1[${runId}] E16 cold wallet tx`,
        actorUserId: sCold.ownerUser,
      },
    });

    const countsBeforeAudit = await readTableCounts(prismaB);

    const auditReport = await runReadOnlyDataIntegrityAudit(prismaB);
    expect(auditReport.results.some((r) => r.status === 'CHECK_FAILED')).toBe(false);

    const checkResults = new Map<string, string[]>();
    for (const item of auditReport.results) {
      checkResults.set(item.check, item.sampleIds);
    }
    const walletReport = await auditParentWalletReconciliation(prismaB);

    const countsAfterAudit = await readTableCounts(prismaB);
    expect(countsAfterAudit).toEqual(countsBeforeAudit); // Read-only guarantee!

    // Detected E16 synthetic anomalies
    expect(checkResults.get('parentWalletLedgerMismatches')).toContain(e16MismatchParentId);
    expect(walletReport.mismatches.some((m) => m.parentId === e16MismatchParentId)).toBe(true);
    expect(checkResults.get('coldParentsWithUnmaterializedWallets')).toContain(e16ColdParentId);
    expect(walletReport.coldParentsWithTransactions).toBeGreaterThanOrEqual(1);

    // Detected E2/E3/E4 synthetic anomalies
    expect(checkResults.get('legacyChargeWithoutBillingState')).toEqual(
      expect.arrayContaining(expectedAnomalyAppointments.slice(0, 2)), // E2 & E3
    );
    expect(checkResults.get('billingStateChargedInconsistencies')).toEqual(
      expect.arrayContaining(expectedAnomalyAppointments.slice(2, 4)), // E4b & E4c
    );
    expect(checkResults.get('billingStateNonChargedWithActiveCharge')).toEqual(
      expect.arrayContaining(expectedAnomalyAppointments.slice(4, 6)), // E4d & E4e
    );

    // Clean runId scenarios must have ZERO integrity errors across all checks
    const mismatchIds = new Set(checkResults.get('parentWalletLedgerMismatches') ?? []);
    const doubleChargeIds = new Set(checkResults.get('multipleActiveChargesPerAppointment') ?? []);
    const chargedInconsistentIds = new Set(checkResults.get('billingStateChargedInconsistencies') ?? []);
    const completedMismatchIds = new Set(checkResults.get('assignmentCompletedSessionsMismatches') ?? []);
    const cancelledChargeIds = new Set(checkResults.get('cancelledAppointmentWithActiveCharge') ?? []);
    const excessRefundIds = new Set(checkResults.get('excessPaymentRefunds') ?? []);

    for (const pid of cleanParentIds) {
      expect(mismatchIds.has(pid)).toBe(false);
    }
    for (const aid of cleanAppointmentIds) {
      expect(doubleChargeIds.has(aid)).toBe(false);
      expect(chargedInconsistentIds.has(aid)).toBe(false);
      expect(cancelledChargeIds.has(aid)).toBe(false);
    }
    for (const saId of cleanAssignmentIds) {
      expect(completedMismatchIds.has(saId)).toBe(false);
    }
    for (const payId of cleanPaymentIds) {
      expect(excessRefundIds.has(payId)).toBe(false);
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // E21: Real PG verification of health migration check, parent notes persistence, and all-session revocation on phone change
  // ─────────────────────────────────────────────────────────────────
  it('E21: verifies DB migration parity in health check, parent notes persistence, and all-session revocation on phone update', async () => {
    const healthService = new DatabaseHealthService(prismaA);
    const health = await healthService.getMigrationStatus();
    expect(health.healthy).toBe(true);
    expect(health.pendingCount).toBe(0);
    expect(health.unfinishedCount).toBe(0);
    expect(health.appliedCount).toBeGreaterThanOrEqual(16);

    const cfgService = app.get<ConfigService<AppConfiguration>>(ConfigService);
    const profiles = new ProfilesService(prismaA);
    const authRepo = new AuthRepository(prismaA);
    const authSvc = new AuthService(authRepo, prismaA, jwt, cfgService);

    const digits = `${Math.floor(1000000 + Math.random() * 8999999)}`;
    const actorUser = await prismaA.user.create({
      data: {
        fullName: `P9a1 ${runId} E21 Owner`,
        phone: `+99891${digits}`,
        passwordHash: await argon2.hash('StrongPass123!'),
        role: Role.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
      },
    });
    const sessionA = await prismaA.userSession.create({
      data: {
        userId: actorUser.id,
        refreshTokenHash: `hashA-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const sessionB = await prismaA.userSession.create({
      data: {
        userId: actorUser.id,
        refreshTokenHash: `hashB-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    expect(sessionA.id).toBeDefined();
    expect(sessionB.id).toBeDefined();

    const parentPhone = `+99893${Math.floor(1000000 + Math.random() * 8999999)}`;
    const createdParent = await profiles.createParent(
      {
        fullName: `P9a1 ${runId} E21 Parent`,
        phone: parentPhone,
        password: 'StrongPassword123!',
        address: 'Toshkent',
        notes: 'Ertalabgi muolaja',
      },
      actorUser.id,
    );
    expect(createdParent.notes).toBe('Ertalabgi muolaja');
    cleanParentIds.push(createdParent.id);

    const listedParents = await profiles.listParents(1, 50);
    const fetchedParent = listedParents.items.find((p) => p.id === createdParent.id);
    expect(fetchedParent?.notes).toBe('Ertalabgi muolaja');

    await profiles.updateParent(createdParent.id, { notes: null }, actorUser.id);
    const clearedParent = await profiles.getParent(createdParent.id);
    expect(clearedParent.notes).toBeNull();

    const newOwnerPhone = `+99894${Math.floor(1000000 + Math.random() * 8999999)}`;
    const updatedOwner = await authSvc.updateMe(actorUser.id, {
      phone: newOwnerPhone,
      currentPassword: 'StrongPass123!',
    });
    expect(updatedOwner.phone).toBe(newOwnerPhone);

    const refreshedOwner = await prismaA.user.findUnique({ where: { id: actorUser.id } });
    expect(refreshedOwner?.tokenVersion).toBe(1);
    const activeSessionsAfter = await prismaA.userSession.count({
      where: { userId: actorUser.id, revokedAt: null },
    });
    expect(activeSessionsAfter).toBe(0);
  });
});
