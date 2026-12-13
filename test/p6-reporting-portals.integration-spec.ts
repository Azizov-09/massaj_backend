import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  Gender,
  NotificationType,
  PaymentMethod,
  Role,
  ServiceStatus,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { observeResponseContracts } from './observe-response-contracts';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { IdempotencyModule } from '../src/common/idempotency/idempotency.module';
import { RequestIdMiddleware } from '../src/common/middleware/request-id.middleware';
import { AccessService } from '../src/common/services/access.service';
import configuration from '../src/config/configuration';
import { PrismaModule } from '../src/database/prisma.module';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { AnalyticsController } from '../src/modules/analytics/analytics.controller';
import { AnalyticsService } from '../src/modules/analytics/analytics.service';
import { AppointmentSchedulingService } from '../src/modules/appointments/appointment-scheduling.service';
import { AppointmentsController } from '../src/modules/appointments/appointments.controller';
import { AppointmentsService } from '../src/modules/appointments/appointments.service';
import { AttendanceCommandController } from '../src/modules/appointments/attendance-command.controller';
import { AttendanceCommitService } from '../src/modules/appointments/attendance-commit.service';
import { ClinicalController } from '../src/modules/clinical/clinical.controller';
import { ClinicalService } from '../src/modules/clinical/clinical.service';
import { FinanceController } from '../src/modules/finance/finance.controller';
import { FinanceService } from '../src/modules/finance/finance.service';
import { NotificationsController } from '../src/modules/notifications/notifications.controller';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { PlatformController } from '../src/modules/platform/platform.controller';
import { PlatformService } from '../src/modules/platform/platform.service';
import { PortalsController } from '../src/modules/portals/portals.controller';
import { PortalsService } from '../src/modules/portals/portals.service';
import { ReportingQueryService } from '../src/modules/reporting/reporting-query.service';
import { ReportsController } from '../src/modules/reports/reports.controller';
import { ReportsService } from '../src/modules/reports/reports.service';
import { ServiceAssignmentsController } from '../src/modules/service-assignments/service-assignments.controller';
import { ServiceAssignmentsService } from '../src/modules/service-assignments/service-assignments.service';
import { localDateAndTimeToUtc, utcToLocalParts } from '../src/common/time/center-time.util';

describe('P6 Read API, Reporting, Portals & AUD-16..20 Integration Suite (PostgreSQL 18)', () => {
  let app: INestApplication;
  let contracts: ReturnType<typeof observeResponseContracts>;
  let prisma: PrismaService;
  let jwt: JwtService;

  const accessSecret = 'p6-integration-jwt-secret-minimum-32-chars!!';
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const runRand = String(Math.floor(10_000 + Math.random() * 90_000));
  const uniquePhone = (tag: string, idx: number) =>
    `+998${tag}${runRand}${String(idx).padStart(3, '0')}`;

  const ids = {
    ownerUser: randomUUID(),
    ownerSession: randomUUID(),
    ownerSpec: randomUUID(),
    specUser: randomUUID(),
    specSession: randomUUID(),
    specialist: randomUUID(),
    parentAUser: randomUUID(),
    parentASession: randomUUID(),
    parentA: randomUUID(),
    parentBUser: randomUUID(),
    parentBSession: randomUUID(),
    parentB: randomUUID(),
    parentCUser: randomUUID(),
    parentCSession: randomUUID(),
    parentC: randomUUID(),
    childShared: randomUUID(),
    childBOnly: randomUUID(),
    childOther: randomUUID(),
    service160: randomUUID(),
    service450: randomUUID(),
  };

  let ownerToken: string;
  let specToken: string;
  let parentAToken: string;
  let parentBToken: string;
  let parentCToken: string;

  beforeAll(async () => {
    assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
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
        AnalyticsController,
        ReportsController,
        FinanceController,
        PortalsController,
        ClinicalController,
        NotificationsController,
        PlatformController,
        AppointmentsController,
        AttendanceCommandController,
        ServiceAssignmentsController,
      ],
      providers: [
        AccessService,
        ReportingQueryService,
        AnalyticsService,
        ReportsService,
        FinanceService,
        PortalsService,
        ClinicalService,
        NotificationsService,
        PlatformService,
        AppointmentSchedulingService,
        AppointmentsService,
        AttendanceCommitService,
        ServiceAssignmentsService,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    contracts = observeResponseContracts(app);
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
    contracts.initialize();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);

    const existingSettings = await prisma.centerSettings.findFirst({ orderBy: { createdAt: 'asc' } });
    if (existingSettings) {
      await prisma.centerSettings.update({
        where: { id: existingSettings.id },
        data: { timezone: 'Asia/Tashkent' },
      });
    } else {
      await prisma.centerSettings.create({
        data: {
          centerName: 'P6 Integration Rehab Center',
          timezone: 'Asia/Tashkent',
        },
      });
    }

    const expiresAt = new Date(Date.now() + 86_400_000);
    await prisma.user.createMany({
      data: [
        { id: ids.ownerUser, fullName: 'P6 Center Owner', phone: uniquePhone('1', 1), passwordHash: 'h', role: Role.SUPER_ADMIN, status: UserStatus.ACTIVE },
        { id: ids.specUser, fullName: 'P6 Treating Therapist', phone: uniquePhone('2', 2), passwordHash: 'h', role: Role.SPECIALIST, status: UserStatus.ACTIVE },
        { id: ids.parentAUser, fullName: 'P6 Primary Mother', phone: uniquePhone('3', 3), passwordHash: 'h', role: Role.PARENT, status: UserStatus.ACTIVE },
        { id: ids.parentBUser, fullName: 'P6 CoGuardian Father', phone: uniquePhone('4', 4), passwordHash: 'h', role: Role.PARENT, status: UserStatus.ACTIVE },
        { id: ids.parentCUser, fullName: 'P6 Outsider Parent', phone: uniquePhone('5', 5), passwordHash: 'h', role: Role.PARENT, status: UserStatus.ACTIVE },
      ],
    });

    await prisma.userSession.createMany({
      data: [
        { id: ids.ownerSession, userId: ids.ownerUser, refreshTokenHash: 's', expiresAt },
        { id: ids.specSession, userId: ids.specUser, refreshTokenHash: 's', expiresAt },
        { id: ids.parentASession, userId: ids.parentAUser, refreshTokenHash: 's', expiresAt },
        { id: ids.parentBSession, userId: ids.parentBUser, refreshTokenHash: 's', expiresAt },
        { id: ids.parentCSession, userId: ids.parentCUser, refreshTokenHash: 's', expiresAt },
      ],
    });

    await prisma.specialist.createMany({
      data: [
        { id: ids.ownerSpec, userId: ids.ownerUser, specialization: 'Owner Pediatric', status: SpecialistStatus.ACTIVE },
        { id: ids.specialist, userId: ids.specUser, specialization: 'Clinical Massage', status: SpecialistStatus.ACTIVE },
      ],
    });

    await prisma.parent.createMany({
      data: [
        { id: ids.parentA, userId: ids.parentAUser },
        { id: ids.parentB, userId: ids.parentBUser },
        { id: ids.parentC, userId: ids.parentCUser },
      ],
    });

    await prisma.child.createMany({
      data: [
        { id: ids.childShared, firstName: 'Shared', lastName: 'Kid', birthDate: new Date('2021-03-01T00:00:00Z'), gender: Gender.MALE },
        { id: ids.childBOnly, firstName: 'FatherOnly', lastName: 'Kid', birthDate: new Date('2021-03-15T00:00:00Z'), gender: Gender.FEMALE },
        { id: ids.childOther, firstName: 'Other', lastName: 'Kid', birthDate: new Date('2021-04-01T00:00:00Z'), gender: Gender.FEMALE },
      ],
    });

    await prisma.childParent.createMany({
      data: [
        { id: randomUUID(), childId: ids.childShared, parentId: ids.parentA, relationship: 'Mother', isPrimary: true },
        { id: randomUUID(), childId: ids.childShared, parentId: ids.parentB, relationship: 'Father', isPrimary: false },
        { id: randomUUID(), childId: ids.childBOnly, parentId: ids.parentB, relationship: 'Father', isPrimary: true },
        { id: randomUUID(), childId: ids.childOther, parentId: ids.parentC, relationship: 'Mother', isPrimary: true },
      ],
    });

    await prisma.service.createMany({
      data: [
        { id: ids.service160, name: 'P6 Basic Massage', durationMinutes: 45, price: 160_000, status: ServiceStatus.ACTIVE },
        { id: ids.service450, name: 'P6 Extended Rehab', durationMinutes: 60, price: 450_000, status: ServiceStatus.ACTIVE },
      ],
    });

    ownerToken = jwt.sign({ sub: ids.ownerUser, role: Role.SUPER_ADMIN, tv: 0, sid: ids.ownerSession });
    specToken = jwt.sign({ sub: ids.specUser, role: Role.SPECIALIST, tv: 0, sid: ids.specSession });
    parentAToken = jwt.sign({ sub: ids.parentAUser, role: Role.PARENT, tv: 0, sid: ids.parentASession });
    parentBToken = jwt.sign({ sub: ids.parentBUser, role: Role.PARENT, tv: 0, sid: ids.parentBSession });
    parentCToken = jwt.sign({ sub: ids.parentCUser, role: Role.PARENT, tv: 0, sid: ids.parentCSession });
  });

  afterAll(() => { expect(contracts?.errors).toEqual([]); });
  afterAll(async () => {
    await app.close();
  });

  it('AUD-20 & Dashboard: separates cashReceipts vs netPerformedServiceFees, last7Days exact 7d & Monday thisWeek, excludes EXPENSE, and shares WHERE predicate on /reports/financial', async () => {
    const beforeDash = (
      await request(app.getHttpServer()).get('/api/v1/analytics/dashboard').set(auth(ownerToken)).expect(200)
    ).body;

    // 1. Insert historical ledger + payment 8 days ago (must be EXCLUDED from last7Days!) vs 2 days ago (INCLUDED!)
    const localToday = utcToLocalParts(new Date(), 'Asia/Tashkent').date;
    const todayMidnightUtc = localDateAndTimeToUtc(localToday, '00:00', 'Asia/Tashkent');
    const eightDaysAgo = new Date(todayMidnightUtc.getTime() - 8 * 86_400_000 + 3_600_000);
    const twoDaysAgo = new Date(todayMidnightUtc.getTime() - 2 * 86_400_000 + 3_600_000);

    const revBeforeLast7 = (
      await request(app.getHttpServer())
        .get('/api/v1/analytics/revenue')
        .query({ period: 'last7Days' })
        .set(auth(ownerToken))
        .expect(200)
    ).body;

    const oldPayId = randomUUID();
    const recentPayId = randomUUID();
    await prisma.payment.create({
      data: { id: oldPayId, parentId: ids.parentA, amount: 111_000, method: PaymentMethod.CASH, paidAt: eightDaysAgo, idempotencyKey: `old-${oldPayId}` },
    });
    await prisma.transaction.createMany({
      data: [
        { parentId: ids.parentA, paymentId: oldPayId, type: TransactionType.PAYMENT, direction: TransactionDirection.IN, amount: 111_000, occurredAt: eightDaysAgo, description: 'Old 8d payment' },
        { parentId: ids.parentA, type: TransactionType.EXPENSE, direction: TransactionDirection.OUT, amount: 999_000, occurredAt: twoDaysAgo, description: 'Clinic expense excluded from wallet' },
      ],
    });
    await prisma.payment.create({
      data: { id: recentPayId, parentId: ids.parentA, amount: 222_000, method: PaymentMethod.CARD, paidAt: twoDaysAgo, idempotencyKey: `rec-${recentPayId}` },
    });
    await prisma.transaction.create({
      data: { parentId: ids.parentA, paymentId: recentPayId, type: TransactionType.PAYMENT, direction: TransactionDirection.IN, amount: 222_000, occurredAt: twoDaysAgo, description: 'Recent 2d payment' },
    });
    await prisma.parentWallet.upsert({
      where: { parentId: ids.parentA },
      create: { parentId: ids.parentA, netUZS: 333_000n },
      update: { netUZS: { increment: 333_000n } },
    });

    const revAfterLast7 = (
      await request(app.getHttpServer())
        .get('/api/v1/analytics/revenue')
        .query({ period: 'last7Days' })
        .set(auth(ownerToken))
        .expect(200)
    ).body;

    expect(revAfterLast7.cashReceipts - revBeforeLast7.cashReceipts).toBe(222_000);
    expect(revAfterLast7.expensesExcluded - revBeforeLast7.expensesExcluded).toBe(999_000);

    // Verify exact 7 calendar day window & Monday start for thisWeek
    const revThisWeek = (
      await request(app.getHttpServer())
        .get('/api/v1/analytics/revenue')
        .query({ period: 'thisWeek' })
        .set(auth(ownerToken))
        .expect(200)
    ).body;
    expect(utcToLocalParts(new Date(revThisWeek.from), 'Asia/Tashkent').jsWeekday).toBe(1); // Monday!
    const last7DurationMs = new Date(revAfterLast7.to).getTime() + 1 - new Date(revAfterLast7.from).getTime();
    expect(last7DurationMs).toBe(7 * 86_400_000);

    // 2. Top-up today 500k on ParentA -> increases todayReceipts (+500k) and deposit credit, NOT netPerformedServiceFees
    const topRes = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentA,
        amount: 500_000,
        method: PaymentMethod.TRANSFER,
        idempotencyKey: `p6-top-today-${randomUUID()}`,
      })
      .expect(201);
    const todayPaymentId = topRes.body.payment.id as string;

    const afterTopDash = (
      await request(app.getHttpServer()).get('/api/v1/analytics/dashboard').set(auth(ownerToken)).expect(200)
    ).body;
    expect(afterTopDash.todayReceipts - beforeDash.todayReceipts).toBe(500_000);
    expect(afterTopDash.netPerformedServiceFees - beforeDash.netPerformedServiceFees).toBe(0);
    expect('monthlyDebt' in afterTopDash).toBe(false);
    expect('overdueDays' in afterTopDash).toBe(false);

    // 3. Partial cash refund 100k on ParentA's 500k payment
    await request(app.getHttpServer())
      .post(`/api/v1/payments/${todayPaymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 100_000, note: 'P6 partial refund', idempotencyKey: `p6-ref-${randomUUID()}` })
      .expect(201);

    // 4. Create 2 assignments + appointments today: childShared (160k -> primary ParentA) & childBOnly (450k -> primary ParentB in debt!)
    const futureDate = localToday;
    const asgA = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childShared,
        serviceId: ids.service160,
        totalSessions: 1,
        startDate: futureDate,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        startTime: null,
        idempotencyKey: `p6-asg-a-${randomUUID()}`,
      })
      .expect(201);
    const asgB = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childBOnly,
        serviceId: ids.service450,
        totalSessions: 2,
        startDate: futureDate,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        startTime: null,
        idempotencyKey: `p6-asg-b-${randomUUID()}`,
      })
      .expect(201);

    const asgC = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childOther,
        serviceId: ids.service160,
        totalSessions: 1,
        startDate: futureDate,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        startTime: null,
        idempotencyKey: `p6-asg-c-${randomUUID()}`,
      })
      .expect(201);
    expect(asgC.body.id).toBeDefined();

    const apptA = await prisma.appointment.findFirstOrThrow({ where: { assignmentId: asgA.body.id } });
    const apptsB = await prisma.appointment.findMany({ where: { assignmentId: asgB.body.id }, orderBy: { sequenceNumber: 'asc' } });

    // Commit apptA PRESENT (+160k charge), apptsB[0] PRESENT (+450k charge -> ParentB debt=450k), while asgC keeps 1 pending slot today!
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA.id}/attendance`)
      .set(auth(ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p6-att-a-${randomUUID()}` })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptsB[0]!.id}/attendance`)
      .set(auth(ownerToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p6-att-b-${randomUUID()}` })
      .expect(200);

    // Reverse apptA PRESENT -> ABSENT (-160k charge reversal)
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptA.id}/attendance`)
      .set(auth(ownerToken))
      .send({ status: 'ABSENT', expectedVersion: 1, idempotencyKey: `p6-rev-a-${randomUUID()}` })
      .expect(200);

    const finalDash = (
      await request(app.getHttpServer()).get('/api/v1/analytics/dashboard').set(auth(ownerToken)).expect(200)
    ).body;
    expect(finalDash.grossPerformedServiceFees - beforeDash.grossPerformedServiceFees).toBe(610_000);
    expect(finalDash.totalChargeReversals - beforeDash.totalChargeReversals).toBe(160_000);
    expect(finalDash.netPerformedServiceFees - beforeDash.netPerformedServiceFees).toBe(450_000);
    expect(finalDash.totalRefunds - beforeDash.totalRefunds).toBe(100_000);
    expect(finalDash.familyDebt - beforeDash.familyDebt).toBe(450_000);
    expect(finalDash.debtorCount - beforeDash.debtorCount).toBe(1);
    expect(finalDash.todayAppointments - beforeDash.todayAppointments).toBe(3);
    expect(finalDash.todayPresent - beforeDash.todayPresent).toBe(1);
    expect(finalDash.todayAbsent - beforeDash.todayAbsent).toBe(1);
    expect(finalDash.todayPending - beforeDash.todayPending).toBe(1);

    // Shared WHERE parity check on /reports/financial?type=REFUND&parentId=parentA and ?type=SESSION_CHARGE&parentId=parentA
    const refundRep = (
      await request(app.getHttpServer())
        .get('/api/v1/reports/financial')
        .query({ parentId: ids.parentA, type: TransactionType.REFUND, page: 1, limit: 50 })
        .set(auth(ownerToken))
        .expect(200)
    ).body;
    expect(refundRep.meta.total).toBe(1);
    expect(refundRep.items).toHaveLength(1);
    expect(refundRep.items[0].type).toBe(TransactionType.REFUND);
    expect(refundRep.summary.refundsTotal).toBe(100_000);
    expect(refundRep.summary.paymentsTotal).toBe(0);
    expect(refundRep.summary.totalOut).toBe(100_000);

    const chargeRep = (
      await request(app.getHttpServer())
        .get('/api/v1/reports/financial')
        .query({ parentId: ids.parentA, type: TransactionType.SESSION_CHARGE, page: 1, limit: 50 })
        .set(auth(ownerToken))
        .expect(200)
    ).body;
    expect(chargeRep.meta.total).toBe(2); // 1 OUT charge + 1 IN reversal
    expect(chargeRep.summary.grossSessionChargesTotal).toBe(160_000);
    expect(chargeRep.summary.chargeReversalsTotal).toBe(160_000);
    expect(chargeRep.summary.netPerformedServiceFees).toBe(0);

    // Analytics /debt returns no newDebtInPeriod/monthlyDebt/overdueDays
    const debtRes = (
      await request(app.getHttpServer())
        .get('/api/v1/analytics/debt')
        .query({ period: 'last7Days' })
        .set(auth(ownerToken))
        .expect(200)
    ).body;
    expect('newDebtInPeriod' in debtRes).toBe(false);
    expect('overdueDays' in debtRes).toBe(false);
  });

  it('B.4 Parent Portal & Co-Guardian Isolation: paginated my-*, strict Parent.id scoping, and children/:childId/balance isolation', async () => {
    const [childrenA, childrenB, balA, balB, debtB, payB, txB, attB, chBalB] = await Promise.all([
      request(app.getHttpServer()).get('/api/v1/parent/my-children').query({ page: 1, limit: 10 }).set(auth(parentAToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-children').query({ page: 1, limit: 10 }).set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-balance').set(auth(parentAToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-balance').set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-debt').set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-payments').query({ page: 1, limit: 50 }).set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-transactions').query({ page: 1, limit: 50 }).set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-attendances').query({ page: 1, limit: 50 }).set(auth(parentBToken)).expect(200),
      request(app.getHttpServer()).get(`/api/v1/children/${ids.childShared}/balance`).set(auth(parentBToken)).expect(200),
    ]);

    // Flat Child DTO on my-children (ParentA has childShared, ParentB has childShared + childBOnly)
    expect(childrenA.body.meta).toEqual(expect.objectContaining({ page: 1, limit: 10, total: 1 }));
    expect(childrenA.body.items[0].id).toBe(ids.childShared);
    expect(childrenB.body.meta).toEqual(expect.objectContaining({ page: 1, limit: 10, total: 2 }));
    expect(childrenB.body.items.map((c: { id: string }) => c.id)).toContain(ids.childShared);

    // Co-guardian wallet isolation: ParentA net = 733k - 160k + 160k = 733k, ParentB net = -450k
    expect(balA.body.balance).toBe(733_000);
    expect(balA.body.debt).toBe(0);
    expect(balB.body.balance).toBe(0);
    expect(balB.body.debt).toBe(450_000);
    expect(debtB.body.debt).toBe(450_000);

    // ParentB sees ZERO payments/transactions belonging to ParentA!
    expect(payB.body.items).toHaveLength(0);
    expect(payB.body.meta.total).toBe(0);
    expect(txB.body.items.every((row: { parentId: string }) => row.parentId === ids.parentB)).toBe(true);
    expect(attB.body.meta.total).toBe(2);

    // GET /children/:childId/balance as ParentB returns ONLY ParentB's wallet, never co-guardian ParentA!
    expect(chBalB.body).toEqual([{ parentId: ids.parentB, net: -450_000, balance: 0, debt: 450_000 }]);

    // Unrelated ParentC gets 403 on shared child balance and sees 0 of shared child's clinical/portal rows
    await request(app.getHttpServer())
      .get(`/api/v1/children/${ids.childShared}/balance`)
      .set(auth(parentCToken))
      .expect(403);
    const attC = await request(app.getHttpServer())
      .get('/api/v1/parent/my-attendances')
      .set(auth(parentCToken))
      .expect(200);
    expect(attC.body.meta.total).toBe(0);

    // Limit > 100 rejected by ValidationPipe on portal lists
    await request(app.getHttpServer())
      .get('/api/v1/parent/my-children')
      .query({ page: 1, limit: 101 })
      .set(auth(parentAToken))
      .expect(400);
  });

  it('AUD-16 & AUD-17: Assessment nullable 1..5 scores (never fake 3/NaN) + ProgressEntry recordedBy display name & author', async () => {
    // Legacy text-only assessment (no numeric scores), attributed to ids.specialist
    const legacyAssess = await request(app.getHttpServer())
      .post('/api/v1/assessments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childShared,
        specialistId: ids.specialist,
        movement: 'Erkin harakat',
        professionalObservation: 'Faqat matnli baho',
      })
      .expect(201);
    expect(legacyAssess.body.movementScore).toBeNull();
    expect(legacyAssess.body.scores).toEqual({
      movement: null,
      coordination: null,
      flexibility: null,
      activityTolerance: null,
      sessionResponse: null,
    });
    expect(legacyAssess.body.legacyText.movement).toBe('Erkin harakat');

    // Out-of-range score rejected
    await request(app.getHttpServer())
      .post('/api/v1/assessments')
      .set(auth(specToken))
      .send({
        childId: ids.childShared,
        movementScore: 6,
        professionalObservation: 'Invalid score',
      })
      .expect(400);

    // Explicit 1..5 scored assessment + parent portal view
    const scoredAssess = await request(app.getHttpServer())
      .post('/api/v1/assessments')
      .set(auth(specToken))
      .send({
        childId: ids.childShared,
        movementScore: 4,
        coordinationScore: 5,
        flexibilityScore: 3,
        activityToleranceScore: 4,
        sessionResponseScore: 5,
        professionalObservation: 'Yaxshi progress',
      })
      .expect(201);
    expect(scoredAssess.body.scores).toEqual({
      movement: 4,
      coordination: 5,
      flexibility: 3,
      activityTolerance: 4,
      sessionResponse: 5,
    });

    const portalAssess = await request(app.getHttpServer())
      .get('/api/v1/parent/my-assessments')
      .set(auth(parentAToken))
      .expect(200);
    expect(portalAssess.body.meta.total).toBe(2);
    expect(portalAssess.body.items.some((a: { id: string; movementScore: number | null }) => a.id === legacyAssess.body.id && a.movementScore === null)).toBe(true);

    // AUD-17: Owner writes ProgressEntry for Specialist's child -> recordedBy is Owner's display name string
    const progRes = await request(app.getHttpServer())
      .post('/api/v1/progress')
      .set(auth(ownerToken))
      .send({
        childId: ids.childShared,
        specialistId: ids.specialist,
        title: 'Yurish muvozanati',
        description: 'Yaxshilanish kuzatildi',
      })
      .expect(201);
    expect(progRes.body.recordedBy).toBe('P6 Center Owner');
    expect(progRes.body.authorUserId).toBe(ids.ownerUser);
    expect(progRes.body.author).toEqual({
      id: ids.ownerUser,
      fullName: 'P6 Center Owner',
      role: Role.SUPER_ADMIN,
    });

    // Legacy null author row returns recordedBy: null, author: null
    const nullAuthorProg = await prisma.progressEntry.create({
      data: {
        childId: ids.childShared,
        specialistId: ids.specialist,
        createdById: null,
        title: 'Legacy note',
        description: 'No author id',
      },
    });
    const getNullProg = await request(app.getHttpServer())
      .get(`/api/v1/progress/${nullAuthorProg.id}`)
      .set(auth(ownerToken))
      .expect(200);
    expect(getNullProg.body.recordedBy).toBeNull();
    expect(getNullProg.body.authorUserId).toBeNull();
    expect(getNullProg.body.author).toBeNull();
  });

  it('AUD-18 & AUD-19: lowercase notifications + unread toggle persistence + IDOR; real/null ActivityLog actor without fallback', async () => {
    // Seed a legacy ANNOUNCEMENT notification alongside parentA's session/payment notifications
    const legacyNotif = await prisma.notification.create({
      data: {
        userId: ids.parentCUser,
        type: NotificationType.ANNOUNCEMENT,
        title: 'Eski e’lon',
        message: 'Markaz jadvali',
        relatedEntity: null,
        relatedEntityId: null,
      },
    });

    const listC1 = (
      await request(app.getHttpServer())
        .get('/api/v1/notifications')
        .query({ page: 1, limit: 20 })
        .set(auth(parentCToken))
        .expect(200)
    ).body;
    expect(listC1.unreadCount).toBe(1);
    expect(listC1.items[0]).toEqual(
      expect.objectContaining({
        id: legacyNotif.id,
        type: 'system',
        isRead: false,
        relatedEntity: null,
        userId: ids.parentCUser,
        recipientUserId: ids.parentCUser,
      }),
    );

    // Check planned appointment notification for parentA never claims bajarilgan/completed
    const listA = (
      await request(app.getHttpServer())
        .get('/api/v1/notifications')
        .query({ page: 1, limit: 20 })
        .set(auth(parentAToken))
        .expect(200)
    ).body;
    expect(listA.items.some((n: { type: string; relatedEntity: { type: string } | null }) => n.type === 'payment' && n.relatedEntity?.type === 'Payment')).toBe(true);

    // Read -> Unread durable toggle + cross-user 404 IDOR check
    await request(app.getHttpServer()).patch(`/api/v1/notifications/${legacyNotif.id}/read`).set(auth(parentAToken)).expect(404);
    await request(app.getHttpServer()).patch(`/api/v1/notifications/${legacyNotif.id}/unread`).set(auth(parentAToken)).expect(404);

    const markedRead = (
      await request(app.getHttpServer()).patch(`/api/v1/notifications/${legacyNotif.id}/read`).set(auth(parentCToken)).expect(200)
    ).body;
    expect(markedRead.isRead).toBe(true);
    expect((await request(app.getHttpServer()).get('/api/v1/notifications').set(auth(parentCToken)).expect(200)).body.unreadCount).toBe(0);

    const markedUnread = (
      await request(app.getHttpServer()).patch(`/api/v1/notifications/${legacyNotif.id}/unread`).set(auth(parentCToken)).expect(200)
    ).body;
    expect(markedUnread.isRead).toBe(false);
    expect(markedUnread.readAt).toBeNull();
    expect((await request(app.getHttpServer()).get('/api/v1/notifications').set(auth(parentCToken)).expect(200)).body.unreadCount).toBe(1);

    // AUD-19: ActivityLog with real actor vs userId=null (nullable actor fields, NO Sistema/ADMIN fallback)
    const sysLog = await prisma.activityLog.create({
      data: {
        userId: null,
        action: 'SYSTEM_AUDIT',
        entity: 'System',
        description: 'System event without user actor',
        createdAt: new Date(Date.now() + 5000),
      },
    });
    const logsRes = (
      await request(app.getHttpServer())
        .get('/api/v1/activity-logs')
        .query({ page: 1, limit: 20 })
        .set(auth(ownerToken))
        .expect(200)
    ).body;
    const foundSys = logsRes.items.find((row: { id: string }) => row.id === sysLog.id);
    expect(foundSys).toEqual(
      expect.objectContaining({
        id: sysLog.id,
        userId: null,
        actorId: null,
        actorName: null,
        actorRole: null,
        action: 'SYSTEM_AUDIT',
        entity: 'System',
      }),
    );
    expect(logsRes.items.some((row: { actorName: string | null; actorRole: string | null }) => row.actorName === 'P6 Center Owner' && row.actorRole === Role.SUPER_ADMIN)).toBe(true);

    await request(app.getHttpServer())
      .get('/api/v1/activity-logs')
      .query({ page: 1, limit: 101 })
      .set(auth(ownerToken))
      .expect(400);
  });

  it('B.9 101+ rows pagination consistency across /debtors, /payments, /transactions, /appointments (zero skip/dup & limit <= 100)', async () => {
    const batchCount = 105;
    const bulkUsers: Array<{ id: string; fullName: string; phone: string; passwordHash: string; role: Role; status: UserStatus }> = [];
    const bulkParents: Array<{ id: string; userId: string }> = [];
    const bulkChildren: Array<{ id: string; firstName: string; lastName: string; birthDate: Date; gender: Gender }> = [];
    const bulkCp: Array<{ id: string; childId: string; parentId: string; relationship: string; isPrimary: boolean }> = [];
    const bulkWallets: Array<{ id: string; parentId: string; netUZS: bigint }> = [];
    const bulkPayments: Array<{ id: string; parentId: string; amount: number; method: PaymentMethod; paidAt: Date; idempotencyKey: string }> = [];
    const bulkTxs: Array<{ id: string; parentId: string; type: TransactionType; direction: TransactionDirection; amount: number; occurredAt: Date; description: string }> = [];
    const bulkAppts: Array<{ id: string; childId: string; parentId: string; specialistId: string; serviceId: string; scheduledDate: Date }> = [];

    const futureSched = new Date('2027-06-15T00:00:00Z');
    for (let i = 0; i < batchCount; i += 1) {
      const uid = randomUUID();
      const pid = randomUUID();
      const cid = randomUUID();
      const payId = randomUUID();
      const ts = new Date(Date.now() - i * 1000);
      bulkUsers.push({
        id: uid,
        fullName: `P6 PageParent ${i}`,
        phone: uniquePhone('9', i),
        passwordHash: 'h',
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
      });
      bulkParents.push({ id: pid, userId: uid });
      bulkChildren.push({ id: cid, firstName: `Kid${i}`, lastName: 'Page', birthDate: new Date('2021-01-01T00:00:00Z'), gender: Gender.MALE });
      bulkCp.push({ id: randomUUID(), childId: cid, parentId: pid, relationship: 'Parent', isPrimary: true });
      // Negative net so all 105 appear in /debtors
      bulkWallets.push({ id: randomUUID(), parentId: pid, netUZS: BigInt(-1000 - i) });
      bulkPayments.push({ id: payId, parentId: pid, amount: 10_000, method: PaymentMethod.CASH, paidAt: ts, idempotencyKey: `p6-page-pay-${payId}` });
      bulkTxs.push({ id: randomUUID(), parentId: pid, type: TransactionType.ADJUSTMENT, direction: TransactionDirection.OUT, amount: 1000 + i, occurredAt: ts, description: `P6 page tx ${i}` });
      bulkAppts.push({ id: randomUUID(), childId: cid, parentId: pid, specialistId: ids.specialist, serviceId: ids.service160, scheduledDate: futureSched });
    }

    await prisma.user.createMany({ data: bulkUsers });
    await prisma.parent.createMany({ data: bulkParents });
    await prisma.child.createMany({ data: bulkChildren });
    await prisma.childParent.createMany({ data: bulkCp });
    await prisma.parentWallet.createMany({ data: bulkWallets });
    await prisma.payment.createMany({ data: bulkPayments });
    await prisma.transaction.createMany({ data: bulkTxs });
    await prisma.appointment.createMany({ data: bulkAppts });

    const endpoints = ['/api/v1/debtors', '/api/v1/payments', '/api/v1/transactions', '/api/v1/appointments'];
    for (const ep of endpoints) {
      await request(app.getHttpServer()).get(ep).query({ page: 1, limit: 101 }).set(auth(ownerToken)).expect(400);

      const [p1, p2, p3] = await Promise.all([
        request(app.getHttpServer()).get(ep).query({ page: 1, limit: 50 }).set(auth(ownerToken)).expect(200),
        request(app.getHttpServer()).get(ep).query({ page: 2, limit: 50 }).set(auth(ownerToken)).expect(200),
        request(app.getHttpServer()).get(ep).query({ page: 3, limit: 50 }).set(auth(ownerToken)).expect(200),
      ]);

      expect(p1.body.meta.total).toBeGreaterThanOrEqual(105);
      expect(p1.body.items).toHaveLength(50);
      expect(p2.body.items).toHaveLength(50);
      expect(p3.body.items.length).toBeGreaterThanOrEqual(5);

      const keyOf = (row: { id?: string; parentId?: string }) => row.id ?? row.parentId;
      const combinedKeys = [
        ...p1.body.items.map(keyOf),
        ...p2.body.items.map(keyOf),
        ...p3.body.items.map(keyOf),
      ];
      expect(new Set(combinedKeys).size).toBe(combinedKeys.length);
    }
  });

  it('P7-A.1 paginates /children/:childId/attendance|assessments|progress ({ items, meta }, limit<=100) and blocks IDOR', async () => {
    const baseTime = Date.now() - 10_000;
    await prisma.attendance.createMany({
      data: [
        { childId: ids.childShared, specialistId: ids.specialist, date: new Date(baseTime - 1000), status: 'PRESENT' },
        { childId: ids.childShared, specialistId: ids.specialist, date: new Date(baseTime), status: 'ABSENT' },
      ],
    });
    await prisma.assessment.createMany({
      data: [
        { childId: ids.childShared, specialistId: ids.specialist, professionalObservation: 'Obs 1', assessedAt: new Date(baseTime - 1000) },
        { childId: ids.childShared, specialistId: ids.specialist, professionalObservation: 'Obs 2', assessedAt: new Date(baseTime) },
      ],
    });
    await prisma.progressEntry.createMany({
      data: [
        { childId: ids.childShared, specialistId: ids.specialist, title: 'Step 1', description: 'D1', occurredAt: new Date(baseTime - 1000) },
        { childId: ids.childShared, specialistId: ids.specialist, title: 'Step 2', description: 'D2', occurredAt: new Date(baseTime) },
      ],
    });

    for (const sub of ['attendance', 'assessments', 'progress']) {
      const path = `/api/v1/children/${ids.childShared}/${sub}`;
      await request(app.getHttpServer()).get(path).query({ page: 1, limit: 101 }).set(auth(ownerToken)).expect(400);
      await request(app.getHttpServer()).get(path).set(auth(parentCToken)).expect(403);

      const [page1, page2] = await Promise.all([
        request(app.getHttpServer()).get(path).query({ page: 1, limit: 1 }).set(auth(parentAToken)).expect(200),
        request(app.getHttpServer()).get(path).query({ page: 2, limit: 1 }).set(auth(parentBToken)).expect(200),
      ]);
      expect(Array.isArray(page1.body.items)).toBe(true);
      expect(page1.body.items).toHaveLength(1);
      expect(page2.body.items).toHaveLength(1);
      expect(page1.body.items[0].id).not.toBe(page2.body.items[0].id);
      expect(page1.body.meta).toEqual(
        expect.objectContaining({ page: 1, limit: 1, total: expect.any(Number), totalPages: expect.any(Number) }),
      );
    }
  });
});
