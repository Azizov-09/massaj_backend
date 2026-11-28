import {
  AppointmentStatus,
  Gender,
  PaymentMethod,
  PrismaClient,
  Role,
  ServiceStatus,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { parseQueryRangeBound } from '../src/common/time/center-time.util';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { ReportingQueryService } from '../src/modules/reporting/reporting-query.service';

function withSingleConnection(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set('connection_limit', '1');
  return url.toString();
}

describe('P7 PostgreSQL Session TimeZone UTC vs Asia/Tashkent Parity (A.2)', () => {
  let prismaUtc: PrismaClient;
  let prismaTashkent: PrismaClient;
  let reportingUtc: ReportingQueryService;
  let reportingTashkent: ReportingQueryService;

  const rand = String(Math.floor(1_000_000 + Math.random() * 8_999_999));
  const uniquePhone = (suffix: string) => `+9988${rand}${suffix.slice(-1)}`;

  const ids = {
    parentUser: randomUUID(),
    parent: randomUUID(),
    specUser: randomUUID(),
    specialist: randomUUID(),
    child: randomUUID(),
    service: randomUUID(),
    assignment: randomUUID(),
    apptBefore: randomUUID(),
    apptInStart: randomUUID(),
    apptInEnd: randomUUID(),
    apptAfter: randomUUID(),
    apptTodayIn: randomUUID(),
    payBefore: randomUUID(),
    payInStart: randomUUID(),
    payInEnd: randomUUID(),
    payAfter: randomUUID(),
    payTodayIn: randomUUID(),
    payTodayOut: randomUUID(),
    txPayInStart: randomUUID(),
    txChargeInEnd: randomUUID(),
    txNullOccurredIn: randomUUID(),
    txChargeBefore: randomUUID(),
    txChargeAfter: randomUUID(),
    txTodayIn: randomUUID(),
  };

  beforeAll(async () => {
    const target = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    const singleUrl = withSingleConnection(target.databaseUrl);

    prismaUtc = new PrismaClient({ datasourceUrl: singleUrl });
    prismaTashkent = new PrismaClient({ datasourceUrl: singleUrl });

    await prismaUtc.$connect();
    await prismaTashkent.$connect();

    await prismaUtc.$executeRawUnsafe("SET TIME ZONE 'UTC'");
    await prismaTashkent.$executeRawUnsafe("SET TIME ZONE 'Asia/Tashkent'");

    const utcTzRows = await prismaUtc.$queryRaw<Array<{ TimeZone: string }>>`SHOW TIME ZONE`;
    const tashkentTzRows = await prismaTashkent.$queryRaw<Array<{ TimeZone: string }>>`SHOW TIME ZONE`;
    expect(utcTzRows[0]?.TimeZone).toBe('UTC');
    expect(tashkentTzRows[0]?.TimeZone).toBe('Asia/Tashkent');

    reportingUtc = new ReportingQueryService(prismaUtc as unknown as PrismaService);
    reportingTashkent = new ReportingQueryService(prismaTashkent as unknown as PrismaService);

    const existingSettings = await prismaUtc.centerSettings.findFirst({ orderBy: { createdAt: 'asc' } });
    if (existingSettings) {
      await prismaUtc.centerSettings.update({
        where: { id: existingSettings.id },
        data: { timezone: 'Asia/Tashkent' },
      });
    } else {
      await prismaUtc.centerSettings.create({
        data: { centerName: 'TZ Parity Center', timezone: 'Asia/Tashkent' },
      });
    }

    await prismaUtc.user.create({
      data: {
        id: ids.parentUser,
        fullName: 'TZ Parity Parent',
        phone: uniquePhone('100001'),
        passwordHash: 'not-used-in-db-tz-parity',
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
        parent: {
          create: {
            id: ids.parent,
            address: 'Tashkent',
          },
        },
      },
    });

    await prismaUtc.user.create({
      data: {
        id: ids.specUser,
        fullName: 'TZ Parity Specialist',
        phone: uniquePhone('100002'),
        passwordHash: 'not-used-in-db-tz-parity',
        role: Role.SPECIALIST,
        status: UserStatus.ACTIVE,
        specialist: {
          create: {
            id: ids.specialist,
            specialization: 'Rehab',
            experienceYears: 5,
            status: SpecialistStatus.ACTIVE,
          },
        },
      },
    });

    await prismaUtc.child.create({
      data: {
        id: ids.child,
        firstName: 'Aziz',
        lastName: 'Parity',
        birthDate: new Date('2021-03-10T00:00:00.000Z'),
        gender: Gender.MALE,
        parents: {
          create: {
            parentId: ids.parent,
            relationship: 'Mother',
            isPrimary: true,
          },
        },
      },
    });

    await prismaUtc.service.create({
      data: {
        id: ids.service,
        name: `TZ Massage ${rand}`,
        durationMinutes: 30,
        price: 120000,
        status: ServiceStatus.ACTIVE,
      },
    });

    await prismaUtc.serviceAssignment.create({
      data: {
        id: ids.assignment,
        childId: ids.child,
        parentId: ids.parent,
        serviceId: ids.service,
        specialistId: ids.specialist,
        serviceNameSnapshot: 'TZ Massage',
        priceSnapshot: 120000,
        durationMinutesSnapshot: 30,
        totalSessions: 5,
        completedSessions: 0,
        startDate: new Date('2024-06-14T00:00:00.000Z'),
        workingDays: [1, 3, 5],
        startTime: '00:05',
        timezone: 'Asia/Tashkent',
      },
    });

    // Boundary timestamps around 2024-06-15 in Asia/Tashkent (+05:00):
    // 2024-06-15 Tashkent = [2024-06-14T19:00:00.000Z .. 2024-06-15T18:59:59.999Z]
    const tsBefore = new Date('2024-06-14T18:55:00.000Z'); // 2024-06-14 23:55 +05
    const tsInStart = new Date('2024-06-14T19:05:00.000Z'); // 2024-06-15 00:05 +05
    const tsInEnd = new Date('2024-06-15T18:55:00.000Z'); // 2024-06-15 23:55 +05
    const tsAfter = new Date('2024-06-15T19:05:00.000Z'); // 2024-06-16 00:05 +05

    const todayBounds = reportingUtc.computePeriodBounds('today', 'Asia/Tashkent');
    const todayIn = new Date(todayBounds.from.getTime() + 5 * 60_000);
    const todayAfter = new Date(todayBounds.toExclusive.getTime() + 5 * 60_000);

    await prismaUtc.appointment.createMany({
      data: [
        {
          id: ids.apptBefore,
          assignmentId: ids.assignment,
          childId: ids.child,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: new Date('2024-06-14T00:00:00.000Z'),
          scheduledLocalTime: '23:55',
          startAt: tsBefore,
          endAt: new Date(tsBefore.getTime() + 30 * 60_000),
          timezone: 'Asia/Tashkent',
          status: AppointmentStatus.SCHEDULED,
        },
        {
          id: ids.apptInStart,
          assignmentId: ids.assignment,
          childId: ids.child,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: new Date('2024-06-15T00:00:00.000Z'),
          scheduledLocalTime: '00:05',
          startAt: tsInStart,
          endAt: new Date(tsInStart.getTime() + 30 * 60_000),
          timezone: 'Asia/Tashkent',
          status: AppointmentStatus.COMPLETED,
        },
        {
          id: ids.apptInEnd,
          assignmentId: ids.assignment,
          childId: ids.child,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: new Date('2024-06-15T00:00:00.000Z'),
          scheduledLocalTime: '23:55',
          startAt: tsInEnd,
          endAt: new Date(tsInEnd.getTime() + 30 * 60_000),
          timezone: 'Asia/Tashkent',
          status: AppointmentStatus.COMPLETED,
        },
        {
          id: ids.apptAfter,
          assignmentId: ids.assignment,
          childId: ids.child,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: new Date('2024-06-16T00:00:00.000Z'),
          scheduledLocalTime: '00:05',
          startAt: tsAfter,
          endAt: new Date(tsAfter.getTime() + 30 * 60_000),
          timezone: 'Asia/Tashkent',
          status: AppointmentStatus.SCHEDULED,
        },
        {
          id: ids.apptTodayIn,
          assignmentId: ids.assignment,
          childId: ids.child,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: null,
          scheduledLocalTime: null,
          startAt: todayIn,
          endAt: new Date(todayIn.getTime() + 30 * 60_000),
          timezone: 'Asia/Tashkent',
          status: AppointmentStatus.SCHEDULED,
        },
      ],
    });

    await prismaUtc.payment.createMany({
      data: [
        {
          id: ids.payBefore,
          parentId: ids.parent,
          amount: 10000,
          method: PaymentMethod.CASH,
          paidAt: tsBefore,
        },
        {
          id: ids.payInStart,
          parentId: ids.parent,
          amount: 250000,
          method: PaymentMethod.CARD,
          paidAt: tsInStart,
        },
        {
          id: ids.payInEnd,
          parentId: ids.parent,
          amount: 150000,
          method: PaymentMethod.TRANSFER,
          paidAt: tsInEnd,
        },
        {
          id: ids.payAfter,
          parentId: ids.parent,
          amount: 30000,
          method: PaymentMethod.CASH,
          paidAt: tsAfter,
        },
        {
          id: ids.payTodayIn,
          parentId: ids.parent,
          amount: 90000,
          method: PaymentMethod.CASH,
          paidAt: todayIn,
        },
        {
          id: ids.payTodayOut,
          parentId: ids.parent,
          amount: 70000,
          method: PaymentMethod.CASH,
          paidAt: todayAfter,
        },
      ],
    });

    await prismaUtc.transaction.createMany({
      data: [
        {
          id: ids.txChargeBefore,
          parentId: ids.parent,
          childId: ids.child,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 50000,
          description: 'Before boundary charge',
          occurredAt: tsBefore,
        },
        {
          id: ids.txPayInStart,
          parentId: ids.parent,
          paymentId: ids.payInStart,
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: 250000,
          description: 'Boundary start payment',
          occurredAt: tsInStart,
        },
        {
          id: ids.txChargeInEnd,
          parentId: ids.parent,
          childId: ids.child,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 120000,
          description: 'Boundary end charge',
          occurredAt: tsInEnd,
        },
        {
          id: ids.txNullOccurredIn,
          parentId: ids.parent,
          childId: ids.child,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 80000,
          description: 'OccurredAt null createdAt inside boundary',
          occurredAt: null,
          createdAt: tsInStart,
        },
        {
          id: ids.txChargeAfter,
          parentId: ids.parent,
          childId: ids.child,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 60000,
          description: 'After boundary charge',
          occurredAt: tsAfter,
        },
        {
          id: ids.txTodayIn,
          parentId: ids.parent,
          paymentId: ids.payTodayIn,
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: 90000,
          description: 'Today boundary payment',
          occurredAt: todayIn,
        },
      ],
    });
  });

  afterAll(async () => {
    await prismaUtc?.$disconnect();
    await prismaTashkent?.$disconnect();
  });

  it('Prisma ORM paidAt, occurredAt, and startAt filters yield identical rows under UTC and Asia/Tashkent sessions', async () => {
    const fromInstant = parseQueryRangeBound('2024-06-15', 'from', 'Asia/Tashkent').utcInstant;
    const toInstant = parseQueryRangeBound('2024-06-15', 'to', 'Asia/Tashkent').utcInstant;
    const range = { gte: fromInstant, lte: toInstant };

    const [
      payUtc,
      payTashkent,
      txUtc,
      txTashkent,
      apptUtc,
      apptTashkent,
    ] = await Promise.all([
      prismaUtc.payment.findMany({
        where: { parentId: ids.parent, paidAt: range },
        orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
        select: { id: true, amount: true, paidAt: true },
      }),
      prismaTashkent.payment.findMany({
        where: { parentId: ids.parent, paidAt: range },
        orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
        select: { id: true, amount: true, paidAt: true },
      }),
      prismaUtc.transaction.findMany({
        where: {
          parentId: ids.parent,
          OR: [{ occurredAt: range }, { AND: [{ occurredAt: null }, { createdAt: range }] }],
        },
        orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, amount: true, occurredAt: true, createdAt: true },
      }),
      prismaTashkent.transaction.findMany({
        where: {
          parentId: ids.parent,
          OR: [{ occurredAt: range }, { AND: [{ occurredAt: null }, { createdAt: range }] }],
        },
        orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, amount: true, occurredAt: true, createdAt: true },
      }),
      prismaUtc.appointment.findMany({
        where: { childId: ids.child, startAt: range },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        select: { id: true, startAt: true, endAt: true },
      }),
      prismaTashkent.appointment.findMany({
        where: { childId: ids.child, startAt: range },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        select: { id: true, startAt: true, endAt: true },
      }),
    ]);

    expect(payUtc.map((r) => r.id)).toEqual([ids.payInStart, ids.payInEnd]);
    expect(payTashkent).toEqual(payUtc);

    expect(new Set(txUtc.map((r) => r.id))).toEqual(
      new Set([ids.txPayInStart, ids.txChargeInEnd, ids.txNullOccurredIn]),
    );
    expect(txTashkent).toEqual(txUtc);

    expect(apptUtc.map((r) => r.id)).toEqual([ids.apptInStart, ids.apptInEnd]);
    expect(apptTashkent).toEqual(apptUtc);
  });

  it('ReportingQueryService getDashboardMetrics, getRevenueAnalytics, and getFinancialReport are identical under UTC and Asia/Tashkent PG sessions', async () => {
    const [
      dashUtc,
      dashTashkent,
      revBoundaryUtc,
      revBoundaryTashkent,
      revMonthUtc,
      revMonthTashkent,
      finUtc,
      finTashkent,
    ] = await Promise.all([
      reportingUtc.getDashboardMetrics(),
      reportingTashkent.getDashboardMetrics(),
      reportingUtc.getRevenueAnalytics('today', '2024-06-15', '2024-06-15'),
      reportingTashkent.getRevenueAnalytics('today', '2024-06-15', '2024-06-15'),
      reportingUtc.getRevenueAnalytics('thisMonth'),
      reportingTashkent.getRevenueAnalytics('thisMonth'),
      reportingUtc.getFinancialReport({ parentId: ids.parent, from: '2024-06-15', to: '2024-06-15', page: 1, limit: 50 }),
      reportingTashkent.getFinancialReport({ parentId: ids.parent, from: '2024-06-15', to: '2024-06-15', page: 1, limit: 50 }),
    ]);

    expect(dashTashkent).toEqual(dashUtc);
    expect(revBoundaryTashkent).toEqual(revBoundaryUtc);
    expect(revMonthTashkent).toEqual(revMonthUtc);
    expect(finTashkent).toEqual(finUtc);

    // finUtc is scoped to ids.parent (random UUID per run) → exact assertion is safe
    expect(finUtc.summary).toMatchObject({
      cashReceiptsByPaidAt: 400000,
      paymentsTotal: 250000,
      grossSessionChargesTotal: 200000,
      netPerformedServiceFees: 200000,
    });
    // revBoundaryUtc is a global (non-parent-scoped) query; with accumulated test data
    // across runs we can only assert it is a positive multiple of the expected increment.
    // The parity assertion above (revBoundaryTashkent === revBoundaryUtc) is the real goal.
    expect(revBoundaryUtc.cashReceipts).toBeGreaterThanOrEqual(400000);
    expect(revBoundaryUtc.cashReceipts % 400000).toBe(0);
    expect(revBoundaryUtc.netPerformedServiceFees).toBeGreaterThanOrEqual(200000);
    expect(revBoundaryUtc.netPerformedServiceFees % 200000).toBe(0);
  });
});
