import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AppointmentBillingStatus,
  AppointmentStatus,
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
import { DomainErrorCode } from '../src/common/errors/domain-codes';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { IdempotencyModule } from '../src/common/idempotency/idempotency.module';
import { RequestIdMiddleware } from '../src/common/middleware/request-id.middleware';
import { AccessService } from '../src/common/services/access.service';
import configuration from '../src/config/configuration';
import { auditParentWalletReconciliation } from '../src/database/data-integrity.audit';
import { PrismaModule } from '../src/database/prisma.module';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { backfillBillingState } from '../scripts/backfill-billing-state';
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
import { ServiceAssignmentsController } from '../src/modules/service-assignments/service-assignments.controller';
import { ServiceAssignmentsService } from '../src/modules/service-assignments/service-assignments.service';

describe('P5 Atomic Attendance, Family Wallet & Billing Cutover Integration Suite (PostgreSQL 18)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let notificationsService: NotificationsService;

  const accessSecret = 'p5-integration-jwt-secret-minimum-32-chars!!';

  const ids = {
    ownerUser: randomUUID(),
    ownerSession1: randomUUID(),
    ownerSession2: randomUUID(),
    ownerSpecialist: randomUUID(),

    ownerNoSpecUser: randomUUID(),
    ownerNoSpecSession: randomUUID(),

    specUser: randomUUID(),
    specSession: randomUUID(),
    specialistProfile: randomUUID(),

    parent1User: randomUUID(),
    parent1Session: randomUUID(),
    parent1: randomUUID(),

    parentMathUser: randomUUID(),
    parentMathSession: randomUUID(),
    parentMath: randomUUID(),

    parentSiblingsUser: randomUUID(),
    parentSiblingsSession: randomUUID(),
    parentSiblings: randomUUID(),

    parentRefundUser: randomUUID(),
    parentRefundSession: randomUUID(),
    parentRefund: randomUUID(),

    parentPagingUser: randomUUID(),
    parentPagingSession: randomUUID(),
    parentPaging: randomUUID(),

    parentLegacyUser: randomUUID(),
    parentLegacy: randomUUID(),

    parentLegacyChargeUser: randomUUID(),
    parentLegacyCharge: randomUUID(),

    childPrimary: randomUUID(),
    childMath: randomUUID(),
    childSibA: randomUUID(),
    childSibB: randomUUID(),
    childRefund: randomUUID(),
    childLegacy: randomUUID(),
    childLegacyCharge: randomUUID(),

    service160: randomUUID(),
    service150: randomUUID(),
    service110: randomUUID(),
    serviceFree: randomUUID(),

    legacyApptNoAsg: randomUUID(),
  };

  let ownerToken: string;
  let ownerToken2: string;
  let ownerNoSpecToken: string;
  let specialistToken: string;
  let parent1Token: string;
  let parentMathToken: string;
  let parentPagingToken: string;

  const uniquePhone = (suffix: string) =>
    `+99896${String(Math.floor(100_000 + Math.random() * 899_999))}${suffix}`;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function expectWalletEqualsLedger(parentId: string): Promise<bigint> {
    const [wallet, grouped] = await Promise.all([
      prisma.parentWallet.findUnique({ where: { parentId }, select: { netUZS: true } }),
      prisma.transaction.groupBy({
        by: ['direction'],
        where: { parentId, type: { not: TransactionType.EXPENSE } },
        _sum: { amount: true },
      }),
    ]);
    let computed = 0n;
    for (const row of grouped) {
      const sum = BigInt(row._sum?.amount ?? 0);
      computed += row.direction === TransactionDirection.IN ? sum : -sum;
    }
    const stored = wallet?.netUZS ?? 0n;
    expect(stored).toBe(computed);
    return stored;
  }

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

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    notificationsService = app.get(NotificationsService);

    const expiresAt = new Date(Date.now() + 86_400_000);
    await prisma.user.createMany({
      data: [
        {
          id: ids.ownerUser,
          fullName: 'P5 Center Owner',
          phone: uniquePhone('1'),
          passwordHash: 'p5-hash',
          role: Role.SUPER_ADMIN,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.ownerNoSpecUser,
          fullName: 'P5 Owner Without Specialist',
          phone: uniquePhone('2'),
          passwordHash: 'p5-hash',
          role: Role.ADMIN,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.specUser,
          fullName: 'P5 Non-Owner Specialist',
          phone: uniquePhone('3'),
          passwordHash: 'p5-hash',
          role: Role.SPECIALIST,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parent1User,
          fullName: 'P5 Primary Parent',
          phone: uniquePhone('4'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentMathUser,
          fullName: 'P5 Math Parent',
          phone: uniquePhone('5'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentSiblingsUser,
          fullName: 'P5 Siblings Parent',
          phone: uniquePhone('6'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentRefundUser,
          fullName: 'P5 Refund Parent',
          phone: uniquePhone('7'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentPagingUser,
          fullName: 'P5 Paging Parent',
          phone: uniquePhone('8'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentLegacyUser,
          fullName: 'P5 Legacy Reconcile Parent',
          phone: uniquePhone('9'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parentLegacyChargeUser,
          fullName: 'P5 Legacy Charge Parent',
          phone: uniquePhone('0'),
          passwordHash: 'p5-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
      ],
    });

    await prisma.userSession.createMany({
      data: [
        { id: ids.ownerSession1, userId: ids.ownerUser, refreshTokenHash: 's1', expiresAt },
        { id: ids.ownerSession2, userId: ids.ownerUser, refreshTokenHash: 's2', expiresAt },
        { id: ids.ownerNoSpecSession, userId: ids.ownerNoSpecUser, refreshTokenHash: 's3', expiresAt },
        { id: ids.specSession, userId: ids.specUser, refreshTokenHash: 's4', expiresAt },
        { id: ids.parent1Session, userId: ids.parent1User, refreshTokenHash: 's5', expiresAt },
        { id: ids.parentMathSession, userId: ids.parentMathUser, refreshTokenHash: 's6', expiresAt },
        { id: ids.parentSiblingsSession, userId: ids.parentSiblingsUser, refreshTokenHash: 's7', expiresAt },
        { id: ids.parentRefundSession, userId: ids.parentRefundUser, refreshTokenHash: 's8', expiresAt },
        { id: ids.parentPagingSession, userId: ids.parentPagingUser, refreshTokenHash: 's9', expiresAt },
      ],
    });

    await prisma.specialist.createMany({
      data: [
        {
          id: ids.ownerSpecialist,
          userId: ids.ownerUser,
          specialization: 'P5 Owner Therapist',
          status: SpecialistStatus.ACTIVE,
        },
        {
          id: ids.specialistProfile,
          userId: ids.specUser,
          specialization: 'External Therapist',
          status: SpecialistStatus.ACTIVE,
        },
      ],
    });

    await prisma.parent.createMany({
      data: [
        { id: ids.parent1, userId: ids.parent1User },
        { id: ids.parentMath, userId: ids.parentMathUser },
        { id: ids.parentSiblings, userId: ids.parentSiblingsUser },
        { id: ids.parentRefund, userId: ids.parentRefundUser },
        { id: ids.parentPaging, userId: ids.parentPagingUser },
        { id: ids.parentLegacy, userId: ids.parentLegacyUser },
        { id: ids.parentLegacyCharge, userId: ids.parentLegacyChargeUser },
      ],
    });

    await prisma.child.createMany({
      data: [
        {
          id: ids.childPrimary,
          firstName: 'Ali',
          lastName: 'P5Primary',
          birthDate: new Date('2021-02-01T00:00:00Z'),
          gender: Gender.MALE,
        },
        {
          id: ids.childMath,
          firstName: 'Dilnoza',
          lastName: 'P5Math',
          birthDate: new Date('2021-05-01T00:00:00Z'),
          gender: Gender.FEMALE,
        },
        {
          id: ids.childSibA,
          firstName: 'Jasur',
          lastName: 'P5SibA',
          birthDate: new Date('2020-04-01T00:00:00Z'),
          gender: Gender.MALE,
        },
        {
          id: ids.childSibB,
          firstName: 'Laylo',
          lastName: 'P5SibB',
          birthDate: new Date('2022-06-01T00:00:00Z'),
          gender: Gender.FEMALE,
        },
        {
          id: ids.childRefund,
          firstName: 'Kamron',
          lastName: 'P5Refund',
          birthDate: new Date('2020-09-01T00:00:00Z'),
          gender: Gender.MALE,
        },
        {
          id: ids.childLegacy,
          firstName: 'Samira',
          lastName: 'P5Legacy',
          birthDate: new Date('2020-01-15T00:00:00Z'),
          gender: Gender.FEMALE,
        },
        {
          id: ids.childLegacyCharge,
          firstName: 'Bobur',
          lastName: 'P5LegacyCharge',
          birthDate: new Date('2021-08-10T00:00:00Z'),
          gender: Gender.MALE,
        },
      ],
    });

    await prisma.childParent.createMany({
      data: [
        { childId: ids.childPrimary, parentId: ids.parent1, relationship: 'Mother', isPrimary: true },
        { childId: ids.childMath, parentId: ids.parentMath, relationship: 'Mother', isPrimary: true },
        { childId: ids.childSibA, parentId: ids.parentSiblings, relationship: 'Father', isPrimary: true },
        { childId: ids.childSibB, parentId: ids.parentSiblings, relationship: 'Father', isPrimary: true },
        { childId: ids.childRefund, parentId: ids.parentRefund, relationship: 'Mother', isPrimary: true },
        { childId: ids.childLegacy, parentId: ids.parentLegacy, relationship: 'Mother', isPrimary: true },
        { childId: ids.childLegacyCharge, parentId: ids.parentLegacyCharge, relationship: 'Father', isPrimary: true },
      ],
    });

    await prisma.service.createMany({
      data: [
        { id: ids.service160, name: 'P5 Pediatric Massage', durationMinutes: 45, price: 160_000, status: ServiceStatus.ACTIVE },
        { id: ids.service150, name: 'P5 Rehab Course', durationMinutes: 45, price: 150_000, status: ServiceStatus.ACTIVE },
        { id: ids.service110, name: 'P5 LFK Session', durationMinutes: 30, price: 110_000, status: ServiceStatus.ACTIVE },
        { id: ids.serviceFree, name: 'P5 Free Consultation', durationMinutes: 20, price: 0, status: ServiceStatus.ACTIVE },
      ],
    });

    await prisma.appointment.create({
      data: {
        id: ids.legacyApptNoAsg,
        childId: ids.childPrimary,
        parentId: ids.parent1,
        specialistId: ids.ownerSpecialist,
        serviceId: ids.service160,
        assignmentId: null,
        scheduledDate: new Date('2026-10-10T00:00:00Z'),
        startAt: new Date('2026-10-10T05:00:00Z'),
        endAt: new Date('2026-10-10T05:45:00Z'),
        status: AppointmentStatus.SCHEDULED,
      },
    });

    ownerToken = jwt.sign({ sub: ids.ownerUser, sid: ids.ownerSession1, role: Role.SUPER_ADMIN, tv: 0 });
    ownerToken2 = jwt.sign({ sub: ids.ownerUser, sid: ids.ownerSession2, role: Role.SUPER_ADMIN, tv: 0 });
    ownerNoSpecToken = jwt.sign({ sub: ids.ownerNoSpecUser, sid: ids.ownerNoSpecSession, role: Role.ADMIN, tv: 0 });
    specialistToken = jwt.sign({ sub: ids.specUser, sid: ids.specSession, role: Role.SPECIALIST, tv: 0 });
    parent1Token = jwt.sign({ sub: ids.parent1User, sid: ids.parent1Session, role: Role.PARENT, tv: 0 });
    parentMathToken = jwt.sign({ sub: ids.parentMathUser, sid: ids.parentMathSession, role: Role.PARENT, tv: 0 });
    parentPagingToken = jwt.sign({ sub: ids.parentPagingUser, sid: ids.parentPagingSession, role: Role.PARENT, tv: 0 });
  });

  afterAll(async () => {
    if (prisma) {
      const ownedUsers = [
        ids.ownerUser,
        ids.ownerNoSpecUser,
        ids.specUser,
        ids.parent1User,
        ids.parentMathUser,
        ids.parentSiblingsUser,
        ids.parentRefundUser,
        ids.parentPagingUser,
        ids.parentLegacyUser,
        ids.parentLegacyChargeUser,
      ];
      const ownedParents = [
        ids.parent1,
        ids.parentMath,
        ids.parentSiblings,
        ids.parentRefund,
        ids.parentPaging,
        ids.parentLegacy,
        ids.parentLegacyCharge,
      ];
      const ownedChildren = [
        ids.childPrimary,
        ids.childMath,
        ids.childSibA,
        ids.childSibB,
        ids.childRefund,
        ids.childLegacy,
        ids.childLegacyCharge,
      ];

      await prisma.$transaction([
        prisma.activityLog.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.notificationDelivery.deleteMany({ where: { notification: { userId: { in: ownedUsers } } } }),
        prisma.notification.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.idempotencyOperation.deleteMany({
          where: { scope: { in: ownedUsers.map((u) => `user:${u}`) } },
        }),
        prisma.attendance.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.appointmentBillingState.deleteMany({
          where: { appointment: { childId: { in: ownedChildren } } },
        }),
        prisma.transaction.deleteMany({ where: { parentId: { in: ownedParents } } }),
        prisma.payment.deleteMany({ where: { parentId: { in: ownedParents } } }),
        prisma.appointment.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.serviceAssignment.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.parentWallet.deleteMany({ where: { parentId: { in: ownedParents } } }),
        prisma.childParent.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.child.deleteMany({ where: { id: { in: ownedChildren } } }),
        prisma.service.deleteMany({
          where: { id: { in: [ids.service160, ids.service150, ids.service110, ids.serviceFree] } },
        }),
        prisma.specialist.deleteMany({
          where: { id: { in: [ids.ownerSpecialist, ids.specialistProfile] } },
        }),
        prisma.parent.deleteMany({ where: { id: { in: ownedParents } } }),
        prisma.userSession.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.user.deleteMany({ where: { id: { in: ownedUsers } } }),
      ]);
      await prisma.$disconnect();
    }
    if (app) {
      await app.close();
    }
  });

  it('T1 & T2 & T3: commits UNMARKED -> PRESENT atomically, replays across new session & concurrent same-key requests, rejects key conflict, and settles dual-device race cleanly', async () => {
    const createAsg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.service160,
        totalSessions: 2,
        startDate: '2026-12-01',
        workingDays: [2, 4],
        startTime: '09:00',
        idempotencyKey: `p5-asg-t1-${randomUUID()}`,
      })
      .expect(201);

    const assignmentId = createAsg.body.id as string;
    const appts = await prisma.appointment.findMany({
      where: { assignmentId },
      orderBy: [{ scheduledDate: 'asc' }, { startAt: 'asc' }, { id: 'asc' }],
    });
    expect(appts).toHaveLength(2);
    const [appt1, appt2] = appts;
    if (!appt1 || !appt2) {
      throw new Error('Expected 2 appointments for T1 assignment');
    }

    const realtimeSpy = jest.spyOn(notificationsService, 'emitRealtimeNotification');
    realtimeSpy.mockClear();

    const commitKey1 = `p5-t1-${randomUUID()}`;
    const payload1 = {
      status: 'PRESENT',
      note: '',
      expectedVersion: 0,
      idempotencyKey: commitKey1,
    };

    // Concurrent same-key requests (two taps / double submit)
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${appt1.id}/attendance`)
        .set(auth(ownerToken))
        .send(payload1),
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${appt1.id}/attendance`)
        .set(auth(ownerToken))
        .send(payload1),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body).toEqual(r2.body);
    expect(r1.body.appointment).toMatchObject({
      id: appt1.id,
      status: 'COMPLETED',
      attendanceStatus: 'PRESENT',
      version: 1,
    });
    expect(r1.body.attendance).toMatchObject({
      appointmentId: appt1.id,
      status: 'PRESENT',
      note: null,
    });
    expect(r1.body.assignment).toMatchObject({
      id: assignmentId,
      completedSessions: 1,
      status: 'ACTIVE',
    });
    expect(r1.body.parentAccount).toEqual({
      parentId: ids.parent1,
      net: -160_000,
      balance: 0,
      debt: 160_000,
    });
    expect(realtimeSpy).toHaveBeenCalledTimes(2);

    const billing1 = await prisma.appointmentBillingState.findUniqueOrThrow({
      where: { appointmentId: appt1.id },
    });
    expect(billing1.status).toBe(AppointmentBillingStatus.CHARGED);
    expect(billing1.activeChargeTransactionId).not.toBeNull();
    const activeChargeId = billing1.activeChargeTransactionId;
    if (!activeChargeId) {
      throw new Error('Expected activeChargeTransactionId after CHARGE');
    }
    expect(billing1.chargedAmount).toBe(160_000);
    expect(await prisma.notification.count({ where: { relatedEntityId: appt1.id, type: NotificationType.SESSION } })).toBe(1);
    expect(await prisma.notification.count({ where: { relatedEntityId: activeChargeId, type: NotificationType.DEBT } })).toBe(1);

    // T3: New JWT session replay with SAME idempotencyKey -> exact cached response, no new emit or charge
    const session2Replay = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${appt1.id}/attendance`)
      .set(auth(ownerToken2))
      .send(payload1)
      .expect(200);
    expect(session2Replay.body).toEqual(r1.body);
    expect(realtimeSpy).toHaveBeenCalledTimes(2);

    // Same key + different body -> 409 IDEMPOTENCY_KEY_CONFLICT
    const keyConflict = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${appt1.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        note: 'Different body',
        expectedVersion: 0,
        idempotencyKey: commitKey1,
      })
      .expect(409);
    expect(keyConflict.body.code).toBe(DomainErrorCode.IDEMPOTENCY_KEY_CONFLICT);

    // Stale expectedVersion with fresh key -> 409 VERSION_CONFLICT
    const staleRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${appt1.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        expectedVersion: 0,
        idempotencyKey: `p5-stale-${randomUUID()}`,
      })
      .expect(409);
    expect(staleRes.body.code).toBe(DomainErrorCode.VERSION_CONFLICT);

    // T2: Parallel dual-device race on appt2 with DIFFERENT idempotencyKeys & SAME expectedVersion=0
    const [raceA, raceB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${appt2.id}/attendance`)
        .set(auth(ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p5-race-a-${randomUUID()}` }),
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${appt2.id}/attendance`)
        .set(auth(ownerToken2))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p5-race-b-${randomUUID()}` }),
    ]);

    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 409]);
    const winner = raceA.status === 200 ? raceA : raceB;
    const loser = raceA.status === 409 ? raceA : raceB;
    expect(loser.body.code).toBe(DomainErrorCode.VERSION_CONFLICT);
    expect(winner.body.assignment).toMatchObject({
      completedSessions: 2,
      status: 'COMPLETED',
    });
    expect(await prisma.transaction.count({ where: { appointmentId: appt2.id } })).toBe(1);
    await expectWalletEqualsLedger(ids.parent1);
    realtimeSpy.mockRestore();
  });

  it('T4 & T5 & T6: UNMARKED->ABSENT (no charge), PRESENT->PRESENT (note only), PRESENT->ABSENT (reversal), ABSENT->PRESENT (archive+re-charge preserving arrivalTime), and blocked ABSENT->PRESENT cases', async () => {
    const createAsg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.service110,
        totalSessions: 3,
        startDate: '2026-12-15',
        workingDays: [2, 4, 6],
        startTime: '11:00',
        idempotencyKey: `p5-asg-t456-${randomUUID()}`,
      })
      .expect(201);
    const assignmentId = createAsg.body.id as string;
    const appts = await prisma.appointment.findMany({
      where: { assignmentId },
      orderBy: [{ scheduledDate: 'asc' }, { startAt: 'asc' }, { id: 'asc' }],
    });
    const [apptAbsent, apptCycle, apptResched] = appts;
    if (!apptAbsent || !apptCycle || !apptResched) {
      throw new Error('Expected 3 appointments for T4/T5/T6 assignment');
    }

    const netBefore = await expectWalletEqualsLedger(ids.parent1);

    // T4: UNMARKED -> ABSENT -> zero charge
    const absRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptAbsent.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        note: 'Child unwell',
        expectedVersion: 0,
        idempotencyKey: `p5-abs-${randomUUID()}`,
      })
      .expect(200);
    expect(absRes.body.appointment).toMatchObject({
      status: 'NO_SHOW',
      attendanceStatus: 'ABSENT',
      version: 1,
    });
    expect(absRes.body.assignment.completedSessions).toBe(0);
    expect(await prisma.transaction.count({ where: { appointmentId: apptAbsent.id } })).toBe(0);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore);

    // ABSENT -> ABSENT note-only update -> version increments, zero charge
    const absNote = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptAbsent.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        note: 'Mother confirmed fever',
        expectedVersion: 1,
        idempotencyKey: `p5-abs-note-${randomUUID()}`,
      })
      .expect(200);
    expect(absNote.body.attendance.note).toBe('Mother confirmed fever');
    expect(absNote.body.appointment.version).toBe(2);
    expect(await prisma.transaction.count({ where: { appointmentId: apptAbsent.id } })).toBe(0);

    // T5 Part 1: UNMARKED -> PRESENT on apptCycle
    const pres1 = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptCycle.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Initial session',
        expectedVersion: 0,
        idempotencyKey: `p5-cycle-p1-${randomUUID()}`,
      })
      .expect(200);
    expect(pres1.body.assignment.completedSessions).toBe(1);
    const firstArrival = (
      await prisma.appointment.findUniqueOrThrow({ where: { id: apptCycle.id } })
    ).actualArrivalTime;
    expect(firstArrival).not.toBeNull();
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore - 110_000n);

    // T5 Part 2: PRESENT -> PRESENT note-only update -> zero extra charges
    const presNote = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptCycle.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Updated clinical note',
        expectedVersion: 1,
        idempotencyKey: `p5-cycle-p-note-${randomUUID()}`,
      })
      .expect(200);
    expect(presNote.body.attendance.note).toBe('Updated clinical note');
    expect(presNote.body.appointment.version).toBe(2);
    expect(presNote.body.assignment.completedSessions).toBe(1);
    expect(await prisma.transaction.count({ where: { appointmentId: apptCycle.id } })).toBe(1);

    // T5 Part 3: PRESENT -> ABSENT reversal
    const revRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptCycle.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        note: 'Wrong child clicked initially',
        expectedVersion: 2,
        idempotencyKey: `p5-cycle-rev-${randomUUID()}`,
      })
      .expect(200);
    expect(revRes.body.appointment).toMatchObject({
      status: 'NO_SHOW',
      attendanceStatus: 'ABSENT',
      version: 3,
    });
    expect(revRes.body.assignment.completedSessions).toBe(0);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore);

    const billingAfterRev = await prisma.appointmentBillingState.findUniqueOrThrow({
      where: { appointmentId: apptCycle.id },
    });
    expect(billingAfterRev.status).toBe(AppointmentBillingStatus.REVERSED);
    expect(billingAfterRev.activeChargeTransactionId).toBeNull();
    const txsRev = await prisma.transaction.findMany({
      where: { appointmentId: apptCycle.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(txsRev.map((t) => ({ type: t.type, direction: t.direction }))).toEqual([
      { type: TransactionType.SESSION_CHARGE, direction: TransactionDirection.OUT },
      { type: TransactionType.SESSION_CHARGE, direction: TransactionDirection.IN },
    ]);
    const [revCharge, revEntry] = txsRev;
    if (!revCharge || !revEntry) {
      throw new Error('Expected 2 ledger rows after reversal');
    }
    expect(revEntry.reversesId).toBe(revCharge.id);

    // T6 Part 1: ABSENT -> PRESENT re-charge cycle -> single Attendance row + ActivityLog + 2nd SESSION_CHARGE + actualArrivalTime preserved
    const reChargeRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptCycle.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Re-confirmed arrival',
        expectedVersion: 3,
        idempotencyKey: `p5-cycle-p2-${randomUUID()}`,
      })
      .expect(200);
    expect(reChargeRes.body.appointment).toMatchObject({
      status: 'COMPLETED',
      attendanceStatus: 'PRESENT',
      version: 4,
    });
    expect(reChargeRes.body.assignment.completedSessions).toBe(1);
    expect(await prisma.attendance.count({ where: { appointmentId: apptCycle.id } })).toBe(1);
    const updatedAppt = await prisma.appointment.findUniqueOrThrow({ where: { id: apptCycle.id } });
    expect(updatedAppt.actualArrivalTime?.toISOString()).toBe(firstArrival?.toISOString());

    const cycleTxs = await prisma.transaction.findMany({
      where: { appointmentId: apptCycle.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(cycleTxs.map((t) => ({ type: t.type, direction: t.direction }))).toEqual([
      { type: TransactionType.SESSION_CHARGE, direction: TransactionDirection.OUT },
      { type: TransactionType.SESSION_CHARGE, direction: TransactionDirection.IN },
      { type: TransactionType.SESSION_CHARGE, direction: TransactionDirection.OUT },
    ]);
    const [, , charge2Tx] = cycleTxs;
    if (!charge2Tx) {
      throw new Error('Expected 3rd ledger row (Charge2)');
    }
    const billingRecharged = await prisma.appointmentBillingState.findUniqueOrThrow({
      where: { appointmentId: apptCycle.id },
    });
    expect(billingRecharged.status).toBe(AppointmentBillingStatus.CHARGED);
    expect(billingRecharged.activeChargeTransactionId).toBe(charge2Tx.id);
    expect(await prisma.activityLog.count({
      where: { entityId: apptCycle.id, action: 'ATTENDANCE_COMMITTED' },
    })).toBe(3);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore - 110_000n);

    // T6 Part 2: ABSENT -> replacement appointment created -> ABSENT->PRESENT blocked with 409 ABSENT_ALREADY_RESCHEDULED
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptResched.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'ABSENT',
        expectedVersion: 0,
        idempotencyKey: `p5-resched-abs-${randomUUID()}`,
      })
      .expect(200);

    const replacementRes = await request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        assignmentId,
        date: '2026-12-29',
        startTime: '14:00',
        rescheduledFrom: apptResched.id,
        idempotencyKey: `p5-resched-new-${randomUUID()}`,
      })
      .expect(201);

    const blockedResched = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptResched.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 1,
        idempotencyKey: `p5-resched-reopen-${randomUUID()}`,
      })
      .expect(409);
    expect(blockedResched.body.code).toBe(DomainErrorCode.ABSENT_ALREADY_RESCHEDULED);

    // T6 Part 3: Capacity exceeded (pending slot holds capacity) then completed exceeded once pending is cancelled & cap lowered
    await prisma.serviceAssignment.update({
      where: { id: assignmentId },
      data: { totalSessions: 2 },
    });
    const capPendingErr = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptAbsent.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 2,
        idempotencyKey: `p5-cap-pending-${randomUUID()}`,
      })
      .expect(409);
    expect(capPendingErr.body.code).toBe(DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED);

    await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${replacementRes.body.id}/status`)
      .set(auth(ownerToken))
      .send({ status: 'CANCELLED' })
      .expect(200);
    await prisma.serviceAssignment.update({
      where: { id: assignmentId },
      data: { totalSessions: 1 },
    });

    const capCompletedErr = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${apptAbsent.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 2,
        idempotencyKey: `p5-cap-completed-${randomUUID()}`,
      })
      .expect(409);
    expect(capCompletedErr.body.code).toBe(DomainErrorCode.ASSIGNMENT_COMPLETED_EXCEEDED);
  });

  it('T7 & T8: handles free service (FREE, 0 ledger rows), rejects missing assignment/snapshot (409), rolls back completely on mid-tx fault without stuck IN_PROGRESS, recovers cleanly on retry, and locks CANCELLED transitions', async () => {
    const netBefore = await expectWalletEqualsLedger(ids.parent1);

    // Free service assignment + PRESENT
    const freeAsg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.serviceFree,
        totalSessions: 1,
        startDate: '2027-01-05',
        workingDays: [2],
        startTime: null,
        idempotencyKey: `p5-free-asg-${randomUUID()}`,
      })
      .expect(201);
    const freeAppt = await prisma.appointment.findFirstOrThrow({
      where: { assignmentId: freeAsg.body.id },
    });
    const freeRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${freeAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 0,
        idempotencyKey: `p5-free-commit-${randomUUID()}`,
      })
      .expect(200);
    expect(freeRes.body.assignment.completedSessions).toBe(1);
    expect(await prisma.transaction.count({ where: { appointmentId: freeAppt.id } })).toBe(0);
    const freeBilling = await prisma.appointmentBillingState.findUniqueOrThrow({
      where: { appointmentId: freeAppt.id },
    });
    expect(freeBilling.status).toBe(AppointmentBillingStatus.FREE);
    expect(freeBilling.activeChargeTransactionId).toBeNull();
    expect(freeBilling.chargedAmount).toBe(0);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore);

    // Legacy appointment with NULL assignmentId -> 409 ASSIGNMENT_REQUIRED
    const noAsgErr = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${ids.legacyApptNoAsg}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 0,
        idempotencyKey: `p5-legacy-noasg-${randomUUID()}`,
      })
      .expect(409);
    expect(noAsgErr.body.code).toBe(DomainErrorCode.ASSIGNMENT_REQUIRED);

    // T8 Fault injection: failure during notifications.create inside tx rolls back EVERYTHING
    const faultAsg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.service160,
        totalSessions: 2,
        startDate: '2027-01-12',
        workingDays: [2, 4],
        startTime: null,
        idempotencyKey: `p5-fault-asg-${randomUUID()}`,
      })
      .expect(201);
    const [faultAppt, cancelAppt] = await prisma.appointment.findMany({
      where: { assignmentId: faultAsg.body.id },
      orderBy: [{ scheduledDate: 'asc' }, { startAt: 'asc' }, { id: 'asc' }],
    });
    if (!faultAppt || !cancelAppt) {
      throw new Error('Expected 2 appointments for fault injection test');
    }

    const createNotifSpy = jest
      .spyOn(notificationsService, 'create')
      .mockRejectedValueOnce(new Error('Injected mid-transaction notification write failure'));
    const realtimeSpy = jest.spyOn(notificationsService, 'emitRealtimeNotification');
    realtimeSpy.mockClear();

    const faultKey = `p5-fault-key-${randomUUID()}`;
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${faultAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Should rollback completely',
        expectedVersion: 0,
        idempotencyKey: faultKey,
      })
      .expect(500);

    createNotifSpy.mockRestore();
    expect(realtimeSpy).not.toHaveBeenCalled();

    // Zero leaked writes in PG after rollback
    expect(
      await prisma.idempotencyOperation.count({
        where: { scope: `user:${ids.ownerUser}`, clientKey: faultKey },
      }),
    ).toBe(0);
    expect(await prisma.attendance.count({ where: { appointmentId: faultAppt.id } })).toBe(0);
    expect(await prisma.transaction.count({ where: { appointmentId: faultAppt.id } })).toBe(0);
    expect(await prisma.appointmentBillingState.findUnique({ where: { appointmentId: faultAppt.id } })).toBeNull();
    const rolledBackAppt = await prisma.appointment.findUniqueOrThrow({ where: { id: faultAppt.id } });
    expect(rolledBackAppt.status).toBe(AppointmentStatus.SCHEDULED);
    expect(rolledBackAppt.version).toBe(0);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore);

    // Retry SAME faultKey -> succeeds cleanly on retry
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${faultAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        note: 'Should rollback completely',
        expectedVersion: 0,
        idempotencyKey: faultKey,
      })
      .expect(200);
    expect(retryRes.body.appointment.status).toBe('COMPLETED');
    expect(realtimeSpy).toHaveBeenCalledTimes(2);
    expect(await expectWalletEqualsLedger(ids.parent1)).toBe(netBefore - 160_000n);
    realtimeSpy.mockRestore();

    // Status CANCELLED blocked after attendance commit -> 409 ATTENDANCE_ALREADY_COMMITTED
    const blockCancel = await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${faultAppt.id}/status`)
      .set(auth(ownerToken))
      .send({ status: 'CANCELLED' })
      .expect(409);
    expect(blockCancel.body.code).toBe(DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED);

    // Attendance on a CANCELLED appointment -> 409 APPOINTMENT_CANCELLED
    await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${cancelAppt.id}/status`)
      .set(auth(ownerToken))
      .send({ status: 'CANCELLED' })
      .expect(200);
    const cancelledCommit = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${cancelAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 0,
        idempotencyKey: `p5-cancelled-${randomUUID()}`,
      })
      .expect(409);
    expect(cancelledCommit.body.code).toBe(DomainErrorCode.APPOINTMENT_CANCELLED);
  });

  it('T9 & T10: verifies 100k - 150k + 70k = 20k math, concurrent sibling charges + top-up race on shared wallet, and single parent row in GET /debtors', async () => {
    // T9: 100k top-up -> 150k charge -> 70k top-up = +20k net (balance 20k, debt 0)
    const top1 = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentMath,
        amount: 100_000,
        method: PaymentMethod.CASH,
        note: 'Advance',
        idempotencyKey: `p5-math-t1-${randomUUID()}`,
      })
      .expect(201);
    expect(top1.body.parentAccount).toEqual({
      parentId: ids.parentMath,
      net: 100_000,
      balance: 100_000,
      debt: 0,
    });

    const mathAsg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childMath,
        serviceId: ids.service150,
        totalSessions: 1,
        startDate: '2027-02-02',
        workingDays: [2],
        startTime: null,
        idempotencyKey: `p5-math-asg-${randomUUID()}`,
      })
      .expect(201);
    const mathAppt = await prisma.appointment.findFirstOrThrow({
      where: { assignmentId: mathAsg.body.id },
    });
    const chargeRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${mathAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 0,
        idempotencyKey: `p5-math-att-${randomUUID()}`,
      })
      .expect(200);
    expect(chargeRes.body.parentAccount).toEqual({
      parentId: ids.parentMath,
      net: -50_000,
      balance: 0,
      debt: 50_000,
    });

    const top2 = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentMath,
        amount: 70_000,
        method: PaymentMethod.CARD,
        idempotencyKey: `p5-math-t2-${randomUUID()}`,
      })
      .expect(201);
    expect(top2.body.parentAccount).toEqual({
      parentId: ids.parentMath,
      net: 20_000,
      balance: 20_000,
      debt: 0,
    });
    expect(await expectWalletEqualsLedger(ids.parentMath)).toBe(20_000n);

    // Verify Parent portal /my-balance and /my-debt match
    const [pBal, pDebt] = await Promise.all([
      request(app.getHttpServer()).get('/api/v1/parent/my-balance').set(auth(parentMathToken)).expect(200),
      request(app.getHttpServer()).get('/api/v1/parent/my-debt').set(auth(parentMathToken)).expect(200),
    ]);
    expect(pBal.body.balance).toBe(20_000);
    expect(pDebt.body.debt).toBe(0);

    // T10: Parallel sibling charges (160k + 110k) + top-up (200k) on shared wallet -> -70k net
    const [asgSibA, asgSibB] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/service-assignments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childSibA,
          serviceId: ids.service160,
          totalSessions: 1,
          startDate: '2027-02-09',
          workingDays: [2],
          startTime: null,
          idempotencyKey: `p5-siba-${randomUUID()}`,
        })
        .expect(201),
      request(app.getHttpServer())
        .post('/api/v1/service-assignments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childSibB,
          serviceId: ids.service110,
          totalSessions: 1,
          startDate: '2027-02-09',
          workingDays: [2],
          startTime: null,
          idempotencyKey: `p5-sibb-${randomUUID()}`,
        })
        .expect(201),
    ]);

    const [apptSibA, apptSibB] = await Promise.all([
      prisma.appointment.findFirstOrThrow({ where: { assignmentId: asgSibA.body.id } }),
      prisma.appointment.findFirstOrThrow({ where: { assignmentId: asgSibB.body.id } }),
    ]);

    const [sibResA, sibResB, sibTopUp] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptSibA.id}/attendance`)
        .set(auth(ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p5-sib-att-a-${randomUUID()}` }),
      request(app.getHttpServer())
        .post(`/api/v1/appointments/${apptSibB.id}/attendance`)
        .set(auth(ownerToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `p5-sib-att-b-${randomUUID()}` }),
      request(app.getHttpServer())
        .post('/api/v1/payments/top-up')
        .set(auth(ownerToken))
        .send({
          parentId: ids.parentSiblings,
          amount: 200_000,
          method: PaymentMethod.TRANSFER,
          idempotencyKey: `p5-sib-top-${randomUUID()}`,
        }),
    ]);

    expect(sibResA.status).toBe(200);
    expect(sibResB.status).toBe(200);
    expect(sibTopUp.status).toBe(201);
    expect(await expectWalletEqualsLedger(ids.parentSiblings)).toBe(-70_000n);

    // GET /debtors lists sibling parent ONCE with combined wallet debt = 70_000 and both children (paginated)
    const debtorsRes = await request(app.getHttpServer())
      .get('/api/v1/debtors')
      .query({ page: 1, limit: 100 })
      .set(auth(ownerToken))
      .expect(200);
    expect(debtorsRes.body.meta).toEqual(expect.objectContaining({ page: 1, limit: 100 }));
    const matching = (
      debtorsRes.body.items as Array<{ parentId: string; debt: number; children: Array<{ id: string }> }>
    ).filter((d) => d.parentId === ids.parentSiblings);
    expect(matching).toHaveLength(1);
    const [matchedDebtor] = matching;
    if (!matchedDebtor) {
      throw new Error('Expected sibling debtor entry');
    }
    expect(matchedDebtor.debt).toBe(70_000);
    expect(matchedDebtor.children.map((c) => c.id).sort()).toEqual(
      [ids.childSibA, ids.childSibB].sort(),
    );
  });

  it('T11 & T12: handles cumulative refunds + idempotency, rejects childId on top-up, normalizes blank note, delegates POST /payments, and passes invalidPaymentRelations SQL', async () => {
    // T12: top-up rejects extra childId -> 400
    await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentRefund,
        childId: ids.childRefund,
        amount: 50_000,
        method: PaymentMethod.CASH,
        idempotencyKey: `p5-reject-child-${randomUUID()}`,
      })
      .expect(400);

    // top-up with note: "" normalizes to null & legacy POST /payments without childId works
    const payKey = `p5-ref-top-${randomUUID()}`;
    const topRes = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentRefund,
        amount: 200_000,
        method: PaymentMethod.CASH,
        note: '',
        idempotencyKey: payKey,
      })
      .expect(201);
    expect(topRes.body.payment.note).toBeNull();
    expect(topRes.body.payment.childId).toBeNull();
    const paymentId = topRes.body.payment.id as string;

    const legacyPayRes = await request(app.getHttpServer())
      .post('/api/v1/payments')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentRefund,
        amount: 50_000,
        method: PaymentMethod.CARD,
        idempotencyKey: `p5-legacy-pay-${randomUUID()}`,
      })
      .expect(201);
    expect(legacyPayRes.body.parentAccount).toEqual({
      parentId: ids.parentRefund,
      net: 250_000,
      balance: 250_000,
      debt: 0,
    });

    // T11: Cumulative refunds on 200k paymentId
    const refundKey1 = `p5-ref-1-${randomUUID()}`;
    const ref1 = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 120_000, note: 'Partial refund', idempotencyKey: refundKey1 })
      .expect(201);
    expect(ref1.body.parentAccount.balance).toBe(130_000);

    // Idempotent replay of refundKey1
    const ref1Replay = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 120_000, note: 'Partial refund', idempotencyKey: refundKey1 })
      .expect(201);
    expect(ref1Replay.body.id).toBe(ref1.body.id);

    // Over limit (120k + 90k > 200k) -> 400 REFUND_LIMIT_EXCEEDED
    const overErr = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 90_000, idempotencyKey: `p5-ref-over-${randomUUID()}` })
      .expect(400);
    expect(overErr.body.code).toBe(DomainErrorCode.REFUND_LIMIT_EXCEEDED);

    // Exact remaining 80k -> 201
    const ref2 = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 80_000, idempotencyKey: `p5-ref-2-${randomUUID()}` })
      .expect(201);
    expect(ref2.body.parentAccount.balance).toBe(50_000);

    // Any further refund -> 400 REFUND_LIMIT_EXCEEDED
    const ref3Err = await request(app.getHttpServer())
      .post(`/api/v1/payments/${paymentId}/refund`)
      .set(auth(ownerToken))
      .send({ amount: 1_000, idempotencyKey: `p5-ref-3-${randomUUID()}` })
      .expect(400);
    expect(ref3Err.body.code).toBe(DomainErrorCode.REFUND_LIMIT_EXCEEDED);
    expect(await expectWalletEqualsLedger(ids.parentRefund)).toBe(50_000n);

    // Execute exact invalidPaymentRelations audit SQL with NULL childId top-up rows present -> 0 violations
    const invalidRows = await prisma.$queryRaw<Array<{ identifier: string }>>`
      SELECT p."id"::text AS identifier
      FROM "Payment" p
      LEFT JOIN "Parent" pr ON pr."id" = p."parentId"
      LEFT JOIN "Child" c ON c."id" = p."childId"
      LEFT JOIN "ChildParent" cp ON cp."childId" = p."childId" AND cp."parentId" = p."parentId"
      WHERE pr."id" IS NULL
         OR (p."childId" IS NOT NULL AND (c."id" IS NULL OR cp."id" IS NULL))
      ORDER BY p."id" LIMIT 100
    `;
    expect(invalidRows).toHaveLength(0);
  });

  it('T13: paginates GET /api/v1/parent/my-transactions across 105 rows (max limit 100), supports date filters, and matches DB ledger', async () => {
    // Seed 104 ledger entries + 1 top-up = 105 transactions across Nov 1-3, 2026
    const txRows = Array.from({ length: 104 }, (_, idx) => ({
      parentId: ids.parentPaging,
      type: TransactionType.ADJUSTMENT,
      direction: TransactionDirection.IN,
      amount: 1_000 + idx,
      description: `Bulk tx ${idx}`,
      occurredAt: new Date(
        idx < 50
          ? `2026-11-01T10:${String(idx % 60).padStart(2, '0')}:00.000Z`
          : `2026-11-02T12:${String(idx % 60).padStart(2, '0')}:00.000Z`,
      ),
    }));
    await prisma.transaction.createMany({ data: txRows });
    const bulkSum = txRows.reduce((acc, row) => acc + BigInt(row.amount), 0n);
    await prisma.parentWallet.upsert({
      where: { parentId: ids.parentPaging },
      create: { parentId: ids.parentPaging, netUZS: bulkSum },
      update: { netUZS: bulkSum },
    });

    // Add 105th via live top-up on Nov 3+ / now
    await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentPaging,
        amount: 5_000,
        method: PaymentMethod.CASH,
        idempotencyKey: `p5-paging-topup-${randomUUID()}`,
      })
      .expect(201);

    const page1 = await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .query({ page: 1, limit: 100 })
      .set(auth(parentPagingToken))
      .expect(200);
    expect(page1.body.items).toHaveLength(100);
    expect(page1.body.meta).toEqual({
      page: 1,
      limit: 100,
      total: 105,
      totalPages: 2,
    });

    const page2 = await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .query({ page: 2, limit: 100 })
      .set(auth(parentPagingToken))
      .expect(200);
    expect(page2.body.items).toHaveLength(5);
    const page1Ids = new Set((page1.body.items as Array<{ id: string }>).map((r) => r.id));
    for (const row of page2.body.items as Array<{ id: string }>) {
      expect(page1Ids.has(row.id)).toBe(false);
    }

    // limit > 100 rejected -> 400
    await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .query({ page: 1, limit: 101 })
      .set(auth(parentPagingToken))
      .expect(400);

    // Date range filter (Nov 1 Tashkent day only = 50 rows)
    const nov1Only = await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .query({ from: '2026-11-01', to: '2026-11-01', page: 1, limit: 100 })
      .set(auth(parentPagingToken))
      .expect(200);
    expect(nov1Only.body.meta.total).toBe(50);

    await expectWalletEqualsLedger(ids.parentPaging);
  });

  it('T14 & T15: retires POST/PATCH /attendance and POST /charges with 410 Gone and enforces OWNER/PARENT/SPECIALIST RBAC + IDOR scoping', async () => {
    // T14: Retired routes -> 410
    const rAttPost = await request(app.getHttpServer())
      .post('/api/v1/attendance')
      .set(auth(ownerToken))
      .send({ childId: ids.childPrimary, status: 'PRESENT' })
      .expect(410);
    expect(rAttPost.body.code).toBe(DomainErrorCode.LEGACY_ATTENDANCE_RETIRED);

    const rAttPatch = await request(app.getHttpServer())
      .patch(`/api/v1/attendance/${randomUUID()}`)
      .set(auth(ownerToken))
      .send({ note: 'retired' })
      .expect(410);
    expect(rAttPatch.body.code).toBe(DomainErrorCode.LEGACY_ATTENDANCE_RETIRED);

    const rCharges = await request(app.getHttpServer())
      .post('/api/v1/charges')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parent1,
        amount: 50_000,
        idempotencyKey: `p5-retired-charge-${randomUUID()}`,
      })
      .expect(410);
    expect(rCharges.body.code).toBe(DomainErrorCode.LEGACY_CHARGES_RETIRED);

    // T15: RBAC on commit attendance & finance
    for (const forbiddenToken of [parent1Token, specialistToken]) {
      await request(app.getHttpServer())
        .post(`/api/v1/appointments/${ids.legacyApptNoAsg}/attendance`)
        .set(auth(forbiddenToken))
        .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `rbac-${randomUUID()}` })
        .expect(403);
      await request(app.getHttpServer())
        .post('/api/v1/payments/top-up')
        .set(auth(forbiddenToken))
        .send({
          parentId: ids.parent1,
          amount: 10_000,
          method: PaymentMethod.CASH,
          idempotencyKey: `rbac-top-${randomUUID()}`,
        })
        .expect(403);
      await request(app.getHttpServer())
        .post(`/api/v1/payments/${randomUUID()}/refund`)
        .set(auth(forbiddenToken))
        .send({ amount: 5_000, idempotencyKey: `rbac-ref-${randomUUID()}` })
        .expect(403);
    }

    // Owner without Specialist profile -> 403 on clinical attendance command
    await request(app.getHttpServer())
      .post(`/api/v1/appointments/${ids.legacyApptNoAsg}/attendance`)
      .set(auth(ownerNoSpecToken))
      .send({ status: 'PRESENT', expectedVersion: 0, idempotencyKey: `nospec-${randomUUID()}` })
      .expect(403);

    // Parent portal my-transactions: ADMIN -> 403; Parent1 sees only Parent1's rows
    await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .set(auth(ownerToken))
      .expect(403);

    const p1Tx = await request(app.getHttpServer())
      .get('/api/v1/parent/my-transactions')
      .set(auth(parent1Token))
      .expect(200);
    expect(p1Tx.body.items.length).toBeGreaterThan(0);
    for (const row of p1Tx.body.items as Array<{ parentId: string }>) {
      expect(row.parentId).toBe(ids.parent1);
    }
  });

  it('T16: blocks UNMARKED->PRESENT with 409 LEGACY_CHARGE_EXISTS when unreversed legacy charge lacks AppointmentBillingState, and backfills unambiguously via backfillBillingState', async () => {
    // 1. Appointment under assignment with an existing unreversed legacy SESSION_CHARGE and NO AppointmentBillingState
    const asgRes = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childLegacyCharge,
        serviceId: ids.service160,
        totalSessions: 1,
        startDate: '2027-03-02',
        workingDays: [2],
        startTime: null,
        idempotencyKey: `p5-t16-asg-${randomUUID()}`,
      })
      .expect(201);
    const legacyAppt = await prisma.appointment.findFirstOrThrow({
      where: { assignmentId: asgRes.body.id },
    });

    const legacyChargeTx = await prisma.transaction.create({
      data: {
        parentId: ids.parentLegacyCharge,
        childId: ids.childLegacyCharge,
        appointmentId: legacyAppt.id,
        assignmentId: asgRes.body.id,
        type: TransactionType.SESSION_CHARGE,
        direction: TransactionDirection.OUT,
        amount: 160_000,
        description: 'Pre-P5 legacy charge without billing state',
      },
    });

    // UNMARKED -> PRESENT must reject with 409 LEGACY_CHARGE_EXISTS and create 0 new charges
    const errRes = await request(app.getHttpServer())
      .post(`/api/v1/appointments/${legacyAppt.id}/attendance`)
      .set(auth(ownerToken))
      .send({
        status: 'PRESENT',
        expectedVersion: 0,
        idempotencyKey: `p5-t16-commit-${randomUUID()}`,
      })
      .expect(409);
    expect(errRes.body.code).toBe(DomainErrorCode.LEGACY_CHARGE_EXISTS);
    expect(await prisma.transaction.count({ where: { appointmentId: legacyAppt.id } })).toBe(1);

    // 2. Ambiguous fixture with 2 unreversed charges -> must be isolated into BLOCKED by backfillBillingState
    const ambiguousAppt = await prisma.appointment.create({
      data: {
        childId: ids.childLegacyCharge,
        parentId: ids.parentLegacyCharge,
        specialistId: ids.ownerSpecialist,
        serviceId: ids.service160,
        scheduledDate: new Date('2026-10-08T00:00:00Z'),
        startAt: new Date('2026-10-08T05:00:00Z'),
        endAt: new Date('2026-10-08T05:45:00Z'),
        status: AppointmentStatus.COMPLETED,
      },
    });
    await prisma.transaction.createMany({
      data: [
        {
          parentId: ids.parentLegacyCharge,
          childId: ids.childLegacyCharge,
          appointmentId: ambiguousAppt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 160_000,
          description: 'Ambiguous legacy charge 1',
        },
        {
          parentId: ids.parentLegacyCharge,
          childId: ids.childLegacyCharge,
          appointmentId: ambiguousAppt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 160_000,
          description: 'Ambiguous legacy charge 2',
        },
      ],
    });

    const dryRun = await backfillBillingState(prisma, false);
    expect(dryRun.plannedCreates).toBeGreaterThanOrEqual(1);
    expect(dryRun.created).toBe(0);
    expect(dryRun.blocked.some((b) => b.appointmentId === ambiguousAppt.id)).toBe(true);
    expect(await prisma.appointmentBillingState.findUnique({ where: { appointmentId: legacyAppt.id } })).toBeNull();

    const applied = await backfillBillingState(prisma, true);
    expect(applied.created).toBeGreaterThanOrEqual(1);
    const createdState = await prisma.appointmentBillingState.findUniqueOrThrow({
      where: { appointmentId: legacyAppt.id },
    });
    expect(createdState.status).toBe(AppointmentBillingStatus.CHARGED);
    expect(createdState.activeChargeTransactionId).toBe(legacyChargeTx.id);
    expect(createdState.chargedAmount).toBe(160_000);
    expect(await prisma.appointmentBillingState.findUnique({ where: { appointmentId: ambiguousAppt.id } })).toBeNull();

    // Idempotent repeat run creates 0 new rows
    const secondRun = await backfillBillingState(prisma, true);
    expect(secondRun.created).toBe(0);
    expect(secondRun.skippedExisting).toBeGreaterThanOrEqual(1);
  });

  it('T17: reconciles cold legacy parent wallet lazily on first P5 op, excludes EXPENSE, and passes auditParentWalletReconciliation', async () => {
    const legacyPay = await prisma.payment.create({
      data: {
        parentId: ids.parentLegacy,
        childId: null,
        amount: 100_000,
        method: PaymentMethod.CASH,
        paidAt: new Date('2026-10-05T10:00:00Z'),
      },
    });
    await prisma.transaction.createMany({
      data: [
        {
          parentId: ids.parentLegacy,
          paymentId: legacyPay.id,
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: 100_000,
          description: 'Legacy opening payment',
        },
        {
          parentId: ids.parentLegacy,
          childId: ids.childLegacy,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 150_000,
          description: 'Legacy session charge',
        },
        {
          parentId: ids.parentLegacy,
          type: TransactionType.EXPENSE,
          direction: TransactionDirection.OUT,
          amount: 500_000,
          description: 'Clinic expense tagged with parentId must be excluded from wallet',
        },
      ],
    });

    const preAudit = await auditParentWalletReconciliation(prisma);
    expect(preAudit.mismatches).toEqual([]);
    expect(preAudit.coldParentsWithTransactions).toBeGreaterThanOrEqual(1);
    expect(await prisma.parentWallet.findUnique({ where: { parentId: ids.parentLegacy } })).toBeNull();

    // First P5 operation opens ParentWallet lazily from prior ledger net (-50k) + 70k = +20k
    const topRes = await request(app.getHttpServer())
      .post('/api/v1/payments/top-up')
      .set(auth(ownerToken))
      .send({
        parentId: ids.parentLegacy,
        amount: 70_000,
        method: PaymentMethod.CASH,
        idempotencyKey: `p5-t17-topup-${randomUUID()}`,
      })
      .expect(201);
    expect(topRes.body.parentAccount).toEqual({
      parentId: ids.parentLegacy,
      net: 20_000,
      balance: 20_000,
      debt: 0,
    });

    const walletRow = await prisma.parentWallet.findUniqueOrThrow({ where: { parentId: ids.parentLegacy } });
    expect(walletRow.netUZS).toBe(20_000n);

    const postAudit = await auditParentWalletReconciliation(prisma);
    expect(postAudit.mismatches).toEqual([]);
  });

  it('T18: returns 503 SERIALIZATION_RETRY_EXHAUSTED with X-Request-Id when max 3 Serializable attempts fail', async () => {
    const reqId = `req-p5-retry-${randomUUID()}`;
    const txSpy = jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValue(Object.assign(new Error('could not serialize access'), { code: 'P2034' }));

    try {
      const res = await request(app.getHttpServer())
        .post('/api/v1/payments/top-up')
        .set('X-Request-Id', reqId)
        .set(auth(ownerToken))
        .send({
          parentId: ids.parentLegacy,
          amount: 25_000,
          method: PaymentMethod.CASH,
          idempotencyKey: `p5-t18-retry-${randomUUID()}`,
        })
        .expect(503);

      expect(res.headers['x-request-id']).toBe(reqId);
      expect(res.body.statusCode).toBe(503);
      expect(res.body.code).toBe(DomainErrorCode.SERIALIZATION_RETRY_EXHAUSTED);
      expect(res.body.requestId).toBe(reqId);
      expect(txSpy).toHaveBeenCalledTimes(3);
    } finally {
      txSpy.mockRestore();
    }
  });
});
