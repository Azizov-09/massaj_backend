import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role, ServiceAssignmentStatus, ServiceStatus, SpecialistStatus, UserStatus } from '@prisma/client';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { AccessService } from '../../common/services/access.service';
import { AppConfiguration } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { AppointmentSchedulingService } from '../appointments/appointment-scheduling.service';
import { ServiceAssignmentsService } from './service-assignments.service';

const IDS = {
  ownerUser: '11111111-1111-4111-8111-111111111111',
  specialist: '22222222-2222-4222-8222-222222222222',
  child: '33333333-3333-4333-8333-333333333333',
  parent1: '44444444-4444-4444-8444-444444444441',
  parent2: '44444444-4444-4444-8444-444444444442',
  service: '55555555-5555-4555-8555-555555555555',
  assignment: '66666666-6666-4666-8666-666666666666',
};

describe('ServiceAssignmentsService (unit)', () => {
  const owner = { id: IDS.ownerUser, role: Role.SUPER_ADMIN, tokenVersion: 0, sessionId: 'sess-1' };
  const config = {
    get: jest.fn((key: string) => (key === 'assignment.maxSessions' ? 20 : undefined)),
  } as unknown as ConfigService<AppConfiguration>;

  function buildService(overrides?: {
    childParents?: Array<{ parentId: string; isPrimary: boolean; parent: { id: string; userId: string; user: { status: UserStatus } } }>;
    existingAssignment?: Record<string, unknown> | null;
    findOverlap?: Record<string, unknown> | null;
  }) {
    const createdAppointments: unknown[] = [];
    const tx: Record<string, any> = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      centerSettings: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Tashkent' }) },
      child: { findUnique: jest.fn().mockResolvedValue({ id: IDS.child, status: 'ACTIVE' }) },
      service: {
        findUnique: jest.fn().mockResolvedValue({
          id: IDS.service,
          name: 'Bolalar massaji',
          price: 180_000,
          durationMinutes: 45,
          status: ServiceStatus.ACTIVE,
        }),
      },
      specialist: {
        findUnique: jest.fn().mockResolvedValue({
          id: IDS.specialist,
          status: SpecialistStatus.ACTIVE,
          user: { status: UserStatus.ACTIVE },
        }),
      },
      childParent: {
        findMany: jest.fn().mockResolvedValue(
          overrides?.childParents ?? [
            {
              parentId: IDS.parent1,
              isPrimary: true,
              parent: { id: IDS.parent1, userId: 'u-p1', user: { status: UserStatus.ACTIVE } },
            },
          ],
        ),
      },
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'idem-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      serviceAssignment: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: IDS.assignment,
          ...data,
          createdAt: new Date('2026-11-25T10:00:00Z'),
          updatedAt: new Date('2026-11-25T10:00:00Z'),
        })),
        findUnique: jest.fn().mockResolvedValue(overrides?.existingAssignment ?? null),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({
          ...(overrides?.existingAssignment ?? {}),
          totalSessions: data.totalSessions,
          status: data.status,
          version: 1,
          updatedAt: new Date('2026-11-25T11:00:00Z'),
        })),
      },
      appointment: {
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          if (args?.orderBy?.scheduledDate === 'desc') {
            return { scheduledDate: new Date('2026-12-06T00:00:00Z') };
          }
          return overrides?.findOverlap ?? null;
        }),
        createMany: jest.fn().mockImplementation(async ({ data }: any) => {
          createdAppointments.push(...data);
          return { count: data.length };
        }),
        count: jest.fn().mockResolvedValue(4),
      },
      activityLog: { create: jest.fn().mockResolvedValue({}) },
    };

    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          status: UserStatus.ACTIVE,
          role: Role.SUPER_ADMIN,
          specialist: { id: IDS.specialist, status: SpecialistStatus.ACTIVE },
        }),
      },
      centerSettings: tx.centerSettings,
      serviceAssignment: tx.serviceAssignment,
      appointment: { ...tx.appointment, groupBy: jest.fn().mockResolvedValue([{ assignmentId: IDS.assignment, _count: { id: 3 } }]) },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;

    const scheduling = new AppointmentSchedulingService(prisma);
    const idempotency = new IdempotencyService(prisma);
    const access = { assertChildAccess: jest.fn().mockResolvedValue(undefined) } as unknown as AccessService;
    const service = new ServiceAssignmentsService(prisma, scheduling, idempotency, access, config);

    return { service, tx, prisma, access, createdAppointments };
  }

  it('creates assignment with exact N Sunday/rollover reservations, snapshot, and 0 completedSessions', async () => {
    const { service, createdAppointments, tx } = buildService();
    const res = await service.create(
      {
        childId: IDS.child,
        serviceId: IDS.service,
        totalSessions: 3,
        startDate: '2026-12-27', // Sunday (0)
        workingDays: [0, 3],
        startTime: null,
        idempotencyKey: 'create-key-1234',
      },
      owner,
    );

    expect(res.totalSessions).toBe(3);
    expect(res.completedSessions).toBe(0);
    expect(res.remainingSessions).toBe(3);
    expect(res.reservedSessions).toBe(3);
    expect(res.price).toBe(180_000);
    expect(res.serviceName).toBe('Bolalar massaji');
    expect(res.durationMinutes).toBe(45);
    expect(res.startTime).toBeNull();
    expect(createdAppointments).toHaveLength(3);
    // 2026-12-27 Sun (0), 2026-12-30 Wed (3), 2027-01-03 Sun (0) -> crosses year!
    expect((createdAppointments as any[]).map((r) => r.scheduledDate.toISOString().slice(0, 10))).toEqual([
      '2026-12-27',
      '2026-12-30',
      '2027-01-03',
    ]);
    expect(tx.$executeRaw).toHaveBeenCalled();
  });

  it('rejects 409 BILLING_PARENT_AMBIGUOUS when multiple guardians lack single isPrimary=true', async () => {
    const { service } = buildService({
      childParents: [
        { parentId: IDS.parent1, isPrimary: false, parent: { id: IDS.parent1, userId: 'u1', user: { status: UserStatus.ACTIVE } } },
        { parentId: IDS.parent2, isPrimary: false, parent: { id: IDS.parent2, userId: 'u2', user: { status: UserStatus.ACTIVE } } },
      ],
    });

    await expect(
      service.create(
        {
          childId: IDS.child,
          serviceId: IDS.service,
          totalSessions: 2,
          startDate: '2026-12-01',
          workingDays: [1, 3],
          startTime: null,
          idempotencyKey: 'ambig-key-1234',
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'BILLING_PARENT_AMBIGUOUS' }),
    });
  });

  it('rejects sessions above configured MAX_ASSIGNMENT_SESSIONS, bad dates, and duplicate workingDays', async () => {
    const { service } = buildService();

    await expect(
      service.create(
        {
          childId: IDS.child,
          serviceId: IDS.service,
          totalSessions: 21, // MAX is 20
          startDate: '2026-12-01',
          workingDays: [1],
          idempotencyKey: 'excess-key-1234',
        },
        owner,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.create(
        {
          childId: IDS.child,
          serviceId: IDS.service,
          totalSessions: 2,
          startDate: '2026-02-31',
          workingDays: [1],
          idempotencyKey: 'baddate-key-1234',
        },
        owner,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.create(
        {
          childId: IDS.child,
          serviceId: IDS.service,
          totalSessions: 2,
          startDate: '2026-12-01',
          workingDays: [1, 1],
          idempotencyKey: 'dupdays-key-1234',
        },
        owner,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('preserves completedSessions & original snapshot prices on extend and forbids ARCHIVED extend', async () => {
    const existing = {
      id: IDS.assignment,
      childId: IDS.child,
      parentId: IDS.parent1,
      serviceId: IDS.service,
      specialistId: IDS.specialist,
      serviceNameSnapshot: 'Old Snapshot Name',
      priceSnapshot: 120_000,
      durationMinutesSnapshot: 30,
      totalSessions: 2,
      completedSessions: 2,
      startDate: new Date('2026-12-01T00:00:00Z'),
      workingDays: [0], // Sunday
      startTime: null,
      timezone: 'Asia/Tashkent',
      status: ServiceAssignmentStatus.COMPLETED,
      version: 0,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      updatedAt: new Date('2026-12-01T00:00:00Z'),
    };
    const { service, createdAppointments } = buildService({ existingAssignment: existing });

    const extended = await service.extend(
      IDS.assignment,
      { additionalSessions: 2, idempotencyKey: 'extend-key-1234' },
      owner,
    );

    expect(extended.totalSessions).toBe(4);
    expect(extended.completedSessions).toBe(2);
    expect(extended.status).toBe(ServiceAssignmentStatus.ACTIVE);
    expect(extended.serviceName).toBe('Old Snapshot Name');
    expect(extended.price).toBe(120_000);
    expect(extended.durationMinutes).toBe(30);
    expect(createdAppointments).toHaveLength(2);
    expect((createdAppointments as any[])[0].priceSnapshot).toBe(120_000);
  });

  it('enforces role and IDOR policy on listForChild', async () => {
    const { service, access, prisma } = buildService({
      existingAssignment: null,
    });
    (prisma.serviceAssignment.findMany as jest.Mock).mockResolvedValue([
      {
        id: IDS.assignment,
        childId: IDS.child,
        parentId: IDS.parent1,
        serviceId: IDS.service,
        specialistId: IDS.specialist,
        serviceNameSnapshot: 'Massaj',
        priceSnapshot: 150_000,
        durationMinutesSnapshot: 45,
        totalSessions: 5,
        completedSessions: 1,
        startDate: new Date('2026-12-01T00:00:00Z'),
        workingDays: [1, 3, 5],
        startTime: '10:00',
        timezone: 'Asia/Tashkent',
        status: ServiceAssignmentStatus.ACTIVE,
        version: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await expect(
      service.listForChild(IDS.child, {
        id: 'spec-u',
        role: Role.SPECIALIST,
        tokenVersion: 0,
        sessionId: 's',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const parentRes = await service.listForChild(IDS.child, {
      id: 'u-p1',
      role: Role.PARENT,
      tokenVersion: 0,
      sessionId: 's',
    });
    expect(access.assertChildAccess).toHaveBeenCalled();
    expect(parentRes[0]?.price).toBe(150_000);
    expect(parentRes[0]?.reservedSessions).toBe(3);

    expect(ConflictException).toBeDefined();
  });
});
