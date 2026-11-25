import { ConflictException, GoneException } from '@nestjs/common';
import { AppointmentStatus, AttendanceStatus, Role, SpecialistStatus, UserStatus } from '@prisma/client';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { PrismaService } from '../../database/prisma.service';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AppointmentsService } from './appointments.service';

const IDS = {
  ownerUser: '11111111-1111-4111-8111-111111111111',
  specialist: '22222222-2222-4222-8222-222222222222',
  child: '33333333-3333-4333-8333-333333333333',
  parent: '44444444-4444-4444-8444-444444444441',
  service: '55555555-5555-4555-8555-555555555555',
  assignment: '66666666-6666-4666-8666-666666666666',
  sourceAppt: '77777777-7777-4777-8777-777777777771',
  newAppt: '77777777-7777-4777-8777-777777777772',
};

describe('AppointmentsService (unit)', () => {
  const owner = { id: IDS.ownerUser, role: Role.SUPER_ADMIN, tokenVersion: 0, sessionId: 'sess-1' };

  function buildService(opts?: {
    pendingCount?: number;
    existingReplacement?: boolean;
    sourceStatus?: AppointmentStatus;
    sourceAttendance?: AttendanceStatus | null;
    overlap?: { id: string; specialistId: string; childId: string } | null;
    listRows?: any[];
  }) {
    const tx: Record<string, any> = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      centerSettings: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Tashkent' }) },
      child: { findUnique: jest.fn().mockResolvedValue({ id: IDS.child, status: 'ACTIVE' }) },
      service: { findUnique: jest.fn().mockResolvedValue({ id: IDS.service, name: 'Massaj', price: 150_000, durationMinutes: 45, status: 'ACTIVE' }) },
      specialist: { findUnique: jest.fn().mockResolvedValue({ id: IDS.specialist, status: SpecialistStatus.ACTIVE, user: { status: UserStatus.ACTIVE } }) },
      serviceAssignment: {
        findUnique: jest.fn().mockResolvedValue({
          id: IDS.assignment,
          childId: IDS.child,
          parentId: IDS.parent,
          serviceId: IDS.service,
          specialistId: IDS.specialist,
          serviceNameSnapshot: 'Massaj',
          priceSnapshot: 150_000,
          durationMinutesSnapshot: 45,
          totalSessions: 5,
          completedSessions: 2,
          timezone: 'Asia/Tashkent',
          status: 'ACTIVE',
          parent: { userId: 'u-parent' },
        }),
      },
      appointment: {
        findUnique: jest.fn().mockResolvedValue({
          id: IDS.sourceAppt,
          childId: IDS.child,
          assignmentId: IDS.assignment,
          status: opts?.sourceStatus ?? AppointmentStatus.NO_SHOW,
          attendanceStatus: opts?.sourceAttendance ?? AttendanceStatus.ABSENT,
        }),
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          if (args?.where?.rescheduledFromId) {
            return opts?.existingReplacement ? { id: 'already-replaced' } : null;
          }
          return opts?.overlap ?? null;
        }),
        count: jest.fn().mockResolvedValue(opts?.pendingCount ?? 2),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: IDS.newAppt,
          ...data,
          attendanceStatus: null,
          actualArrivalTime: null,
          createdAt: new Date('2026-11-25T10:00:00Z'),
          updatedAt: new Date('2026-11-25T10:00:00Z'),
          child: { firstName: 'Ali', lastName: 'Valiyev' },
          specialist: { user: { fullName: 'Owner' } },
          service: { name: 'Massaj', price: 150_000, durationMinutes: 45 },
        })),
      },
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'idem-1' }),
        update: jest.fn().mockResolvedValue({}),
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
      appointment: {
        findMany: jest.fn().mockResolvedValue(opts?.listRows ?? []),
        count: jest.fn().mockResolvedValue((opts?.listRows ?? []).length),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (arg: unknown) => {
        if (Array.isArray(arg)) return Promise.all(arg);
        return (arg as (t: unknown) => unknown)(tx);
      }),
    } as unknown as PrismaService;

    const scheduling = new AppointmentSchedulingService(prisma);
    const idempotency = new IdempotencyService(prisma);
    const service = new AppointmentsService(prisma, scheduling, idempotency);
    return { service, tx };
  }

  it('retires legacy PATCH /appointments/:id with 410 Gone', () => {
    const { service } = buildService();
    expect(() => service.retireLegacyUpdate()).toThrow(GoneException);
  });

  it('rejects excess reservation with 409 ASSIGNMENT_CAPACITY_EXCEEDED when pending == remaining', async () => {
    // total=5, completed=2 -> remaining=3; pendingCount=3 -> 409
    const { service } = buildService({ pendingCount: 3 });

    await expect(
      service.create(
        {
          childId: IDS.child,
          assignmentId: IDS.assignment,
          date: '2026-12-05',
          startTime: null,
          idempotencyKey: 'cap-exceeded-123',
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'ASSIGNMENT_CAPACITY_EXCEEDED' }),
    });
  });

  it('rejects duplicate replacement from ABSENT appointment with 409 RESCHEDULE_ALREADY_EXISTS', async () => {
    const { service } = buildService({ existingReplacement: true });

    await expect(
      service.create(
        {
          childId: IDS.child,
          assignmentId: IDS.assignment,
          date: '2026-12-06',
          startTime: '14:00',
          rescheduledFrom: IDS.sourceAppt,
          idempotencyKey: 'resched-dup-1234',
        },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'RESCHEDULE_ALREADY_EXISTS' }),
    });
  });

  it('presents legacy appointments where scheduledDate and snapshots are NULL without crashing', async () => {
    const legacyRow = {
      id: 'legacy-1',
      assignmentId: null,
      childId: IDS.child,
      parentId: IDS.parent,
      specialistId: IDS.specialist,
      serviceId: IDS.service,
      serviceNameSnapshot: null,
      priceSnapshot: null,
      durationMinutesSnapshot: null,
      scheduledDate: null,
      scheduledLocalTime: null,
      startAt: new Date('2026-10-05T19:30:00Z'), // 2026-10-06 00:30 in Tashkent!
      endAt: new Date('2026-10-05T20:15:00Z'),
      timezone: 'Asia/Tashkent',
      status: AppointmentStatus.COMPLETED,
      attendanceStatus: AttendanceStatus.PRESENT,
      actualArrivalTime: null,
      rescheduledFromId: null,
      version: 0,
      notes: 'Legacy',
      createdAt: new Date('2026-10-01T10:00:00Z'),
      updatedAt: new Date('2026-10-05T20:15:00Z'),
      child: { firstName: 'Sardor', lastName: 'Karimov' },
      specialist: { user: { fullName: 'Dr Owner' } },
      service: { name: 'Umumiy massaj', price: 140_000, durationMinutes: 45 },
    };

    const { service } = buildService({ listRows: [legacyRow] });
    const res = await service.list({ page: 1, limit: 50 }, owner);

    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toEqual(
      expect.objectContaining({
        id: 'legacy-1',
        scheduledDate: null,
        date: '2026-10-06',
        startTime: '00:30',
        endTime: '01:15',
        serviceName: 'Umumiy massaj',
        price: 140_000,
        durationMinutes: 45,
        childName: 'Sardor Karimov',
        specialistName: 'Dr Owner',
      }),
    );

    const specialistRes = await service.list(
      { page: 1, limit: 50 },
      { id: 'sp-u', role: Role.SPECIALIST, tokenVersion: 0, sessionId: 's' },
    );
    expect(specialistRes.items[0]?.price).toBeUndefined();
    expect(ConflictException).toBeDefined();
  });
});
