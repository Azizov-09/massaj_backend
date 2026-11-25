import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AppointmentStatus,
  AttendanceStatus,
  Gender,
  Role,
  ServiceStatus,
  SpecialistStatus,
  UserStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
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
import { AppointmentSchedulingService } from '../src/modules/appointments/appointment-scheduling.service';
import { AppointmentsController } from '../src/modules/appointments/appointments.controller';
import { AppointmentsService } from '../src/modules/appointments/appointments.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { ServiceAssignmentsController } from '../src/modules/service-assignments/service-assignments.controller';
import { ServiceAssignmentsService } from '../src/modules/service-assignments/service-assignments.service';

describe('P4 ServiceAssignments & Appointments Integration Suite (PostgreSQL 18)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const accessSecret = 'p4-integration-jwt-secret-minimum-32-chars!!';
  const maxSessions = 25;

  const ids = {
    ownerUser: randomUUID(),
    ownerSession: randomUUID(),
    ownerSpecialist: randomUUID(),
    secondSpecUser: randomUUID(),
    secondSpecSession: randomUUID(),
    secondSpecialist: randomUUID(),
    parent1User: randomUUID(),
    parent1Session: randomUUID(),
    parent1: randomUUID(),
    parent2User: randomUUID(),
    parent2Session: randomUUID(),
    parent2: randomUUID(),
    otherParentUser: randomUUID(),
    otherParentSession: randomUUID(),
    otherParent: randomUUID(),
    childPrimary: randomUUID(),
    childTwoServices: randomUUID(),
    childAmbiguous: randomUUID(),
    serviceA: randomUUID(),
    serviceB: randomUUID(),
    legacyAppt: randomUUID(),
    manualCapAssignment: randomUUID(),
  };

  let ownerToken: string;
  let specialistToken: string;
  let parent1Token: string;
  let otherParentToken: string;

  const uniquePhone = (suffix: string) => `+99895${String(Math.floor(100_000 + Math.random() * 899_999))}${suffix}`;

  beforeAll(async () => {
    assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    process.env.JWT_ACCESS_SECRET = accessSecret;
    process.env.MAX_ASSIGNMENT_SESSIONS = String(maxSessions);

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
      controllers: [AppointmentsController, ServiceAssignmentsController],
      providers: [
        AccessService,
        AppointmentSchedulingService,
        AppointmentsService,
        ServiceAssignmentsService,
        {
          provide: NotificationsService,
          useValue: {
            create: async () => undefined,
            emitRealtimeNotification: () => undefined,
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use((req: any, res: any, next: () => void) => new RequestIdMiddleware().use(req, res, next));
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

    const expiresAt = new Date(Date.now() + 86_400_000);
    await prisma.user.createMany({
      data: [
        {
          id: ids.ownerUser,
          fullName: 'P4 Center Owner',
          phone: uniquePhone('1'),
          passwordHash: 'p4-hash',
          role: Role.SUPER_ADMIN,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.secondSpecUser,
          fullName: 'P4 Other Specialist',
          phone: uniquePhone('2'),
          passwordHash: 'p4-hash',
          role: Role.SPECIALIST,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parent1User,
          fullName: 'P4 Parent One',
          phone: uniquePhone('3'),
          passwordHash: 'p4-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.parent2User,
          fullName: 'P4 Parent Two',
          phone: uniquePhone('4'),
          passwordHash: 'p4-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
        {
          id: ids.otherParentUser,
          fullName: 'P4 Unrelated Parent',
          phone: uniquePhone('5'),
          passwordHash: 'p4-hash',
          role: Role.PARENT,
          status: UserStatus.ACTIVE,
        },
      ],
    });

    await prisma.userSession.createMany({
      data: [
        { id: ids.ownerSession, userId: ids.ownerUser, refreshTokenHash: 'h1', expiresAt },
        { id: ids.secondSpecSession, userId: ids.secondSpecUser, refreshTokenHash: 'h2', expiresAt },
        { id: ids.parent1Session, userId: ids.parent1User, refreshTokenHash: 'h3', expiresAt },
        { id: ids.parent2Session, userId: ids.parent2User, refreshTokenHash: 'h4', expiresAt },
        { id: ids.otherParentSession, userId: ids.otherParentUser, refreshTokenHash: 'h5', expiresAt },
      ],
    });

    await prisma.specialist.createMany({
      data: [
        {
          id: ids.ownerSpecialist,
          userId: ids.ownerUser,
          specialization: 'Owner Clinical Massage',
          status: SpecialistStatus.ACTIVE,
        },
        {
          id: ids.secondSpecialist,
          userId: ids.secondSpecUser,
          specialization: 'External PT',
          status: SpecialistStatus.ACTIVE,
        },
      ],
    });

    await prisma.parent.createMany({
      data: [
        { id: ids.parent1, userId: ids.parent1User },
        { id: ids.parent2, userId: ids.parent2User },
        { id: ids.otherParent, userId: ids.otherParentUser },
      ],
    });

    await prisma.child.createMany({
      data: [
        {
          id: ids.childPrimary,
          firstName: 'Aziz',
          lastName: 'P4Primary',
          birthDate: new Date('2021-03-10T00:00:00Z'),
          gender: Gender.MALE,
        },
        {
          id: ids.childTwoServices,
          firstName: 'Madina',
          lastName: 'P4Multi',
          birthDate: new Date('2020-07-15T00:00:00Z'),
          gender: Gender.FEMALE,
        },
        {
          id: ids.childAmbiguous,
          firstName: 'Umid',
          lastName: 'P4Ambiguous',
          birthDate: new Date('2022-01-20T00:00:00Z'),
          gender: Gender.MALE,
        },
      ],
    });

    await prisma.childParent.createMany({
      data: [
        { childId: ids.childPrimary, parentId: ids.parent1, relationship: 'Mother', isPrimary: true },
        { childId: ids.childTwoServices, parentId: ids.parent1, relationship: 'Mother', isPrimary: true },
        { childId: ids.childAmbiguous, parentId: ids.parent1, relationship: 'Mother', isPrimary: false },
        { childId: ids.childAmbiguous, parentId: ids.parent2, relationship: 'Father', isPrimary: false },
      ],
    });

    await prisma.service.createMany({
      data: [
        { id: ids.serviceA, name: 'Ortopedik Massaj', durationMinutes: 45, price: 160_000, status: ServiceStatus.ACTIVE },
        { id: ids.serviceB, name: 'LFK Mashguloti', durationMinutes: 30, price: 110_000, status: ServiceStatus.ACTIVE },
      ],
    });

    // Legacy appointment with scheduledDate=NULL & NULL snapshots for Req 9 read test
    await prisma.appointment.create({
      data: {
        id: ids.legacyAppt,
        childId: ids.childPrimary,
        parentId: ids.parent1,
        specialistId: ids.ownerSpecialist,
        serviceId: ids.serviceA,
        scheduledDate: null,
        scheduledLocalTime: null,
        startAt: new Date('2026-10-05T19:30:00Z'), // 2026-10-06 00:30 Tashkent
        endAt: new Date('2026-10-05T20:15:00Z'),
        status: AppointmentStatus.COMPLETED,
        attendanceStatus: AttendanceStatus.PRESENT,
      },
    });

    ownerToken = jwt.sign({ sub: ids.ownerUser, sid: ids.ownerSession, role: Role.SUPER_ADMIN, tv: 0 });
    specialistToken = jwt.sign({ sub: ids.secondSpecUser, sid: ids.secondSpecSession, role: Role.SPECIALIST, tv: 0 });
    parent1Token = jwt.sign({ sub: ids.parent1User, sid: ids.parent1Session, role: Role.PARENT, tv: 0 });
    otherParentToken = jwt.sign({ sub: ids.otherParentUser, sid: ids.otherParentSession, role: Role.PARENT, tv: 0 });
  });

  afterAll(async () => {
    if (prisma) {
      const ownedUsers = [
        ids.ownerUser,
        ids.secondSpecUser,
        ids.parent1User,
        ids.parent2User,
        ids.otherParentUser,
      ];
      const ownedChildren = [ids.childPrimary, ids.childTwoServices, ids.childAmbiguous];

      await prisma.$transaction([
        prisma.activityLog.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.notification.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.idempotencyOperation.deleteMany({
          where: { scope: { in: ownedUsers.map((u) => `user:${u}`) } },
        }),
        prisma.attendance.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.appointmentBillingState.deleteMany({
          where: { appointment: { childId: { in: ownedChildren } } },
        }),
        prisma.appointment.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.serviceAssignment.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.childParent.deleteMany({ where: { childId: { in: ownedChildren } } }),
        prisma.child.deleteMany({ where: { id: { in: ownedChildren } } }),
        prisma.service.deleteMany({ where: { id: { in: [ids.serviceA, ids.serviceB] } } }),
        prisma.specialist.deleteMany({ where: { id: { in: [ids.ownerSpecialist, ids.secondSpecialist] } } }),
        prisma.parent.deleteMany({ where: { id: { in: [ids.parent1, ids.parent2, ids.otherParent] } } }),
        prisma.userSession.deleteMany({ where: { userId: { in: ownedUsers } } }),
        prisma.user.deleteMany({ where: { id: { in: ownedUsers } } }),
      ]);
      await prisma.$disconnect();
    }
    if (app) {
      await app.close();
    }
  });

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  it('creates N Sunday + year-rollover reservations once, replays idempotently, rejects key conflict, and leaves money untouched', async () => {
    const key = `p4-create-asg-${randomUUID()}`;
    const body = {
      childId: ids.childPrimary,
      serviceId: ids.serviceA,
      totalSessions: 4,
      startDate: '2026-12-27', // Sunday (0)
      workingDays: [0, 3], // Sunday & Wednesday across 2026 -> 2027
      startTime: '10:00',
      idempotencyKey: key,
    };

    const res1 = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send(body)
      .expect(201);

    expect(res1.body).toMatchObject({
      childId: ids.childPrimary,
      parentId: ids.parent1,
      serviceId: ids.serviceA,
      serviceName: 'Ortopedik Massaj',
      price: 160_000,
      durationMinutes: 45,
      totalSessions: 4,
      completedSessions: 0,
      remainingSessions: 4,
      reservedSessions: 4,
      startDate: '2026-12-27',
      workingDays: [0, 3],
      startTime: '10:00',
      timezone: 'Asia/Tashkent',
      status: 'ACTIVE',
    });

    const createdReservations = await prisma.appointment.findMany({
      where: { assignmentId: res1.body.id },
      orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
    });
    expect(createdReservations).toHaveLength(4);
    expect(createdReservations.map((r) => r.scheduledDate?.toISOString().slice(0, 10))).toEqual([
      '2026-12-27',
      '2026-12-30',
      '2027-01-03',
      '2027-01-06',
    ]);
    // 10:00 Asia/Tashkent (UTC+5) -> 05:00Z
    expect(createdReservations[0]!.startAt?.toISOString()).toBe('2026-12-27T05:00:00.000Z');
    expect(createdReservations[0]!.endAt?.toISOString()).toBe('2026-12-27T05:45:00.000Z');

    // No financial rows in P4
    expect(await prisma.parentWallet.count({ where: { parentId: ids.parent1 } })).toBe(0);
    expect(await prisma.transaction.count({ where: { parentId: ids.parent1 } })).toBe(0);

    // Retry with same idempotencyKey -> same DTO, NO duplicates
    const retry = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send(body)
      .expect(201);
    expect(retry.body.id).toBe(res1.body.id);
    expect(await prisma.appointment.count({ where: { assignmentId: res1.body.id } })).toBe(4);

    // Same key + different body -> 409 IDEMPOTENCY_KEY_CONFLICT
    const diff = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({ ...body, totalSessions: 2 })
      .expect(409);
    expect(diff.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(diff.body.requestId).toBeDefined();

    // Update catalog service price; verify assignment snapshots remain frozen & extend preserves snapshot
    await prisma.service.update({
      where: { id: ids.serviceA },
      data: { price: 250_000, name: 'Updated Massaj' },
    });

    const extendKey = `p4-extend-${randomUUID()}`;
    const ext = await request(app.getHttpServer())
      .post(`/api/v1/service-assignments/${res1.body.id}/extend`)
      .set(auth(ownerToken))
      .send({ additionalSessions: 2, idempotencyKey: extendKey })
      .expect(200);
    expect(ext.body.totalSessions).toBe(6);
    expect(ext.body.completedSessions).toBe(0);
    expect(ext.body.price).toBe(160_000);
    expect(ext.body.serviceName).toBe('Ortopedik Massaj');
    expect(ext.body.reservedSessions).toBe(6);

    // Retry extend -> no duplicate increment
    const extRetry = await request(app.getHttpServer())
      .post(`/api/v1/service-assignments/${res1.body.id}/extend`)
      .set(auth(ownerToken))
      .send({ additionalSessions: 2, idempotencyKey: extendKey })
      .expect(200);
    expect(extRetry.body.totalSessions).toBe(6);

    // Restore catalog name/price for later specs
    await prisma.service.update({
      where: { id: ids.serviceA },
      data: { price: 160_000, name: 'Ortopedik Massaj' },
    });
  });

  it('supports two independent services (10 and 5 sessions) for one child, multiple untimed slots, IDOR guards, and legacy NULL scheduledDate', async () => {
    const asg10 = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childTwoServices,
        serviceId: ids.serviceA,
        totalSessions: 10,
        startDate: '2026-01-30', // Month rollover Jan -> Feb
        workingDays: [5, 1],
        startTime: null,
        idempotencyKey: `p4-multi-10-${randomUUID()}`,
      })
      .expect(201);

    const asg5 = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childTwoServices,
        serviceId: ids.serviceB,
        totalSessions: 5,
        startDate: '2026-01-30', // Same day untimed allowed alongside ServiceA!
        workingDays: [5, 2],
        startTime: null,
        idempotencyKey: `p4-multi-5-${randomUUID()}`,
      })
      .expect(201);

    expect(asg10.body.reservedSessions).toBe(10);
    expect(asg5.body.reservedSessions).toBe(5);

    // Parent of child sees both; unrelated parent gets 403 IDOR; specialist gets 403
    const parentView = await request(app.getHttpServer())
      .get(`/api/v1/children/${ids.childTwoServices}/service-assignments`)
      .set(auth(parent1Token))
      .expect(200);
    expect(Array.isArray(parentView.body)).toBe(true);
    expect(parentView.body).toHaveLength(2);
    expect(parentView.body.map((a: any) => a.totalSessions).sort((x: number, y: number) => x - y)).toEqual([5, 10]);

    await request(app.getHttpServer())
      .get(`/api/v1/children/${ids.childTwoServices}/service-assignments`)
      .set(auth(otherParentToken))
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/children/${ids.childTwoServices}/service-assignments`)
      .set(auth(specialistToken))
      .expect(403);

    // Unrelated parent querying GET /appointments for childPrimary sees 0 rows & 404 on direct get
    const otherParentList = await request(app.getHttpServer())
      .get('/api/v1/appointments')
      .query({ childId: ids.childPrimary })
      .set(auth(otherParentToken))
      .expect(200);
    expect(otherParentList.body.items).toEqual([]);

    await request(app.getHttpServer())
      .get(`/api/v1/appointments/${ids.legacyAppt}`)
      .set(auth(otherParentToken))
      .expect(404);

    // Filter + limit<=100 + stable scheduledDate+id ordering check
    const filteredList = await request(app.getHttpServer())
      .get('/api/v1/appointments')
      .query({ assignmentId: asg5.body.id, from: '2026-01-01', to: '2026-12-31', limit: 50, page: 1 })
      .set(auth(ownerToken))
      .expect(200);
    expect(filteredList.body.items).toHaveLength(5);
    const datesOrder = filteredList.body.items.map((x: any) => `${x.scheduledDate}:${x.id}`);
    expect(datesOrder).toEqual([...datesOrder].sort());

    await request(app.getHttpServer())
      .get('/api/v1/appointments')
      .query({ limit: 101 })
      .set(auth(ownerToken))
      .expect(400);

    // Legacy appointment with scheduledDate=NULL reads cleanly in Tashkent date
    const legacyDetail = await request(app.getHttpServer())
      .get(`/api/v1/appointments/${ids.legacyAppt}`)
      .set(auth(ownerToken))
      .expect(200);
    expect(legacyDetail.body.scheduledDate).toBeNull();
    expect(legacyDetail.body.date).toBe('2026-10-06');
    expect(legacyDetail.body.startTime).toBe('00:30');
    expect(legacyDetail.body.childName).toBe('Aziz P4Primary');
    expect(legacyDetail.body.serviceName).toBe('Ortopedik Massaj');
  });

  it('rejects ambiguous billing guardian (409), invalid calendar dates, excessive N, and mass-assignment fields', async () => {
    const ambig = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childAmbiguous,
        serviceId: ids.serviceA,
        totalSessions: 3,
        startDate: '2026-12-01',
        workingDays: [2, 4],
        startTime: null,
        idempotencyKey: `p4-ambig-${randomUUID()}`,
      })
      .expect(409);
    expect(ambig.body.code).toBe('BILLING_PARENT_AMBIGUOUS');
    expect(ambig.body.requestId).toBeDefined();

    // Impossible date 2026-02-31
    await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.serviceA,
        totalSessions: 2,
        startDate: '2026-02-31',
        workingDays: [1],
        idempotencyKey: `p4-baddate-${randomUUID()}`,
      })
      .expect(400);

    // Zero, fractional, excessive (> MAX_ASSIGNMENT_SESSIONS = 25)
    for (const badN of [0, 1.5, maxSessions + 1]) {
      await request(app.getHttpServer())
        .post('/api/v1/service-assignments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          serviceId: ids.serviceA,
          totalSessions: badN,
          startDate: '2026-12-01',
          workingDays: [1],
          idempotencyKey: `p4-badn-${badN}-${randomUUID()}`,
        })
        .expect(400);
    }

    // Mass assignment rejection on price, completedSessions, parentId
    for (const extra of [{ price: 1 }, { completedSessions: 5 }, { parentId: ids.parent2 }]) {
      const massRes = await request(app.getHttpServer())
        .post('/api/v1/service-assignments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          serviceId: ids.serviceA,
          totalSessions: 1,
          startDate: '2027-02-01',
          workingDays: [1],
          idempotencyKey: `p4-mass-${randomUUID()}`,
          ...extra,
        })
        .expect(400);
      expect(massRes.body.code).toBe('VALIDATION_ERROR');
      expect(massRes.body.requestId).toBeDefined();
    }

    // Mass assignment rejection on POST /appointments
    await request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        assignmentId: randomUUID(),
        date: '2027-02-01',
        parentId: ids.parent2,
        price: 1,
        idempotencyKey: `p4-appt-mass-${randomUUID()}`,
      })
      .expect(400);
  });

  it('prevents parallel capacity race, parallel timed overlap, double reschedule from ABSENT, and retires legacy PATCH', async () => {
    // Prepare assignment with totalSessions=2, completedSessions=1, 0 active appointments -> 1 slot left!
    await prisma.serviceAssignment.create({
      data: {
        id: ids.manualCapAssignment,
        childId: ids.childPrimary,
        parentId: ids.parent1,
        serviceId: ids.serviceA,
        specialistId: ids.ownerSpecialist,
        serviceNameSnapshot: 'Capacity Controlled',
        priceSnapshot: 160_000,
        durationMinutesSnapshot: 45,
        totalSessions: 2,
        completedSessions: 1,
        startDate: new Date('2027-03-01T00:00:00Z'),
        workingDays: [1, 3, 5],
        startTime: null,
        timezone: 'Asia/Tashkent',
      },
    });

    // Two parallel POST /appointments competing for the single remaining session
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: ids.manualCapAssignment,
          date: '2027-03-10',
          startTime: '11:00',
          idempotencyKey: `p4-race-cap-1-${randomUUID()}`,
        }),
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: ids.manualCapAssignment,
          date: '2027-03-12',
          startTime: '11:00',
          idempotencyKey: `p4-race-cap-2-${randomUUID()}`,
        }),
    ]);

    const capStatuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(capStatuses).toEqual([201, 409]);
    const winner = r1.status === 201 ? r1 : r2;
    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.body.code).toBe('ASSIGNMENT_CAPACITY_EXCEEDED');
    expect(loser.body.requestId).toBeDefined();

    // Cancel winner to release capacity + slot, verify CANCELLED does NOT block reuse or overlap
    await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${winner.body.id}/status`)
      .set(auth(ownerToken))
      .send({ status: AppointmentStatus.CANCELLED })
      .expect(200);

    // Parallel timed overlap check on another assignment with capacity >= 2 (14:00-14:45 vs 14:15-15:00)
    const cap2Asg = await request(app.getHttpServer())
      .post('/api/v1/service-assignments')
      .set(auth(ownerToken))
      .send({
        childId: ids.childPrimary,
        serviceId: ids.serviceA,
        totalSessions: 2,
        startDate: '2027-04-05',
        workingDays: [1],
        startTime: null,
        idempotencyKey: `p4-cap2-asg-${randomUUID()}`,
      })
      .expect(201);

    // Cancel auto reservations to test manual timed parallel overlap
    await prisma.appointment.updateMany({
      where: { assignmentId: cap2Asg.body.id },
      data: { status: AppointmentStatus.CANCELLED },
    });

    const [ov1, ov2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: cap2Asg.body.id,
          date: '2027-04-10',
          startTime: '14:00',
          idempotencyKey: `p4-ov-1-${randomUUID()}`,
        }),
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: cap2Asg.body.id,
          date: '2027-04-10',
          startTime: '14:15',
          idempotencyKey: `p4-ov-2-${randomUUID()}`,
        }),
    ]);
    expect([ov1.status, ov2.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const ovLoser = ov1.status === 409 ? ov1 : ov2;
    expect(ovLoser.body.code).toBe('SPECIALIST_TIME_CONFLICT');
    expect(ovLoser.body.requestId).toBeDefined();
    expect(JSON.stringify(ovLoser.body)).not.toMatch(/SELECT|prisma|Appointment_|stack/i);

    // Reschedule race on an ABSENT (NO_SHOW) source appointment
    const absentSourceId = randomUUID();
    await prisma.appointment.create({
      data: {
        id: absentSourceId,
        assignmentId: ids.manualCapAssignment,
        childId: ids.childPrimary,
        parentId: ids.parent1,
        specialistId: ids.ownerSpecialist,
        serviceId: ids.serviceA,
        serviceNameSnapshot: 'Capacity Controlled',
        priceSnapshot: 160_000,
        durationMinutesSnapshot: 45,
        scheduledDate: new Date('2027-03-01T00:00:00Z'),
        scheduledLocalTime: '09:00',
        startAt: new Date('2027-03-01T04:00:00Z'),
        endAt: new Date('2027-03-01T04:45:00Z'),
        timezone: 'Asia/Tashkent',
        status: AppointmentStatus.NO_SHOW,
        attendanceStatus: AttendanceStatus.ABSENT,
      },
    });

    const [rs1, rs2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: ids.manualCapAssignment,
          date: '2027-03-15',
          startTime: '15:00',
          rescheduledFrom: absentSourceId,
          idempotencyKey: `p4-rs-1-${randomUUID()}`,
        }),
      request(app.getHttpServer())
        .post('/api/v1/appointments')
        .set(auth(ownerToken))
        .send({
          childId: ids.childPrimary,
          assignmentId: ids.manualCapAssignment,
          date: '2027-03-16',
          startTime: '15:00',
          rescheduledFrom: absentSourceId,
          idempotencyKey: `p4-rs-2-${randomUUID()}`,
        }),
    ]);

    expect([rs1.status, rs2.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const rsLoser = rs1.status === 409 ? rs1 : rs2;
    expect(rsLoser.body.code).toBe('RESCHEDULE_ALREADY_EXISTS');
    expect(await prisma.appointment.count({ where: { rescheduledFromId: absentSourceId } })).toBe(1);

    // Retired legacy PATCH /appointments/:id returns 410 Gone
    const gone = await request(app.getHttpServer())
      .patch(`/api/v1/appointments/${absentSourceId}`)
      .set(auth(ownerToken))
      .send({ notes: 'hack' })
      .expect(410);
    expect(gone.body.code).toBe('LEGACY_APPOINTMENT_PATCH_RETIRED');

    // Re-check auth on retry: revoke session and retry same idempotency key -> 401
    const replayPayload = {
      childId: ids.childPrimary,
      assignmentId: cap2Asg.body.id,
      date: '2027-04-20',
      startTime: null,
      idempotencyKey: `p4-reauth-${randomUUID()}`,
    };
    await request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set(auth(ownerToken))
      .send(replayPayload)
      .expect(201);

    await prisma.userSession.update({
      where: { id: ids.ownerSession },
      data: { revokedAt: new Date() },
    });
    await request(app.getHttpServer())
      .post('/api/v1/appointments')
      .set(auth(ownerToken))
      .send(replayPayload)
      .expect(401);
  });
});
