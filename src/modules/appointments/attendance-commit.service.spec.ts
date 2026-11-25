import { ConflictException, ForbiddenException } from '@nestjs/common';
import {
  AppointmentBillingStatus,
  AppointmentStatus,
  AttendanceStatus,
  ChildStatus,
  Role,
  ServiceAssignmentStatus,
  ServiceStatus,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { PrismaService } from '../../database/prisma.service';
import { FinanceService } from '../finance/finance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AttendanceCommitService } from './attendance-commit.service';

const IDS = {
  ownerUser: '11111111-1111-4111-8111-111111111111',
  specialist: '22222222-2222-4222-8222-222222222222',
  child: '33333333-3333-4333-8333-333333333333',
  parent: '44444444-4444-4444-8444-444444444441',
  parentUser: '44444444-4444-4444-8444-444444444499',
  service: '55555555-5555-4555-8555-555555555555',
  assignment: '66666666-6666-4666-8666-666666666666',
  appointment: '77777777-7777-4777-8777-777777777771',
};

describe('AttendanceCommitService (unit)', () => {
  const owner = { id: IDS.ownerUser, role: Role.SUPER_ADMIN, tokenVersion: 0, sessionId: 's-1' };

  function setup(opts?: {
    priceSnapshot?: number | null;
    assignmentPriceSnapshot?: number | null;
    version?: number;
    attendanceStatus?: AttendanceStatus | null;
    completedSessions?: number;
    totalSessions?: number;
    billingStatus?: AppointmentBillingStatus;
    activeChargeId?: string;
    activeReplacements?: number;
    netUZS?: bigint;
    actualArrivalTime?: Date | null;
  }) {
    const initialNet = opts?.netUZS ?? 100_000n;
    const price = opts && 'priceSnapshot' in opts ? opts.priceSnapshot : 150_000;
    const asgPrice = opts && 'assignmentPriceSnapshot' in opts ? opts.assignmentPriceSnapshot : 150_000;

    const tx: Record<string, any> = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: {
        findUnique: jest.fn().mockResolvedValue({
          status: UserStatus.ACTIVE,
          role: Role.SUPER_ADMIN,
          specialist: { id: IDS.specialist, status: SpecialistStatus.ACTIVE },
        }),
      },
      child: { findUnique: jest.fn().mockResolvedValue({ id: IDS.child, status: ChildStatus.ACTIVE }) },
      service: { findUnique: jest.fn().mockResolvedValue({ id: IDS.service, name: 'Massaj', price: 999_999, durationMinutes: 45, status: ServiceStatus.ACTIVE }) },
      specialist: { findUnique: jest.fn().mockResolvedValue({ id: IDS.specialist, status: SpecialistStatus.ACTIVE, user: { status: UserStatus.ACTIVE } }) },
      childParent: { findUnique: jest.fn().mockResolvedValue({ id: 'cp-1', parent: { user: { status: UserStatus.ACTIVE } } }) },
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'idem-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      serviceAssignment: {
        findUnique: jest.fn().mockResolvedValue({
          id: IDS.assignment,
          childId: IDS.child,
          parentId: IDS.parent,
          serviceId: IDS.service,
          specialistId: IDS.specialist,
          serviceNameSnapshot: 'Massaj',
          priceSnapshot: asgPrice,
          durationMinutesSnapshot: 45,
          totalSessions: opts?.totalSessions ?? 5,
          completedSessions: opts?.completedSessions ?? 0,
          startDate: new Date('2026-11-25T00:00:00Z'),
          workingDays: [1, 3, 5],
          startTime: '10:00',
          timezone: 'Asia/Tashkent',
          status: ServiceAssignmentStatus.ACTIVE,
          version: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: IDS.assignment,
          childId: IDS.child,
          parentId: IDS.parent,
          serviceId: IDS.service,
          specialistId: IDS.specialist,
          serviceNameSnapshot: 'Massaj',
          priceSnapshot: asgPrice ?? 0,
          durationMinutesSnapshot: 45,
          totalSessions: opts?.totalSessions ?? 5,
          completedSessions: data.completedSessions,
          startDate: new Date('2026-11-25T00:00:00Z'),
          workingDays: [1, 3, 5],
          startTime: '10:00',
          timezone: 'Asia/Tashkent',
          status: data.status,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      appointment: {
        findUnique: jest.fn().mockImplementation(async (args: any) => {
          if (args?.select?.parentId && !args?.select?.version) {
            return { id: IDS.appointment, parentId: IDS.parent, assignmentId: IDS.assignment };
          }
          return {
            id: IDS.appointment,
            assignmentId: IDS.assignment,
            childId: IDS.child,
            parentId: IDS.parent,
            specialistId: IDS.specialist,
            serviceId: IDS.service,
            serviceNameSnapshot: 'Massaj',
            priceSnapshot: price,
            durationMinutesSnapshot: 45,
            startAt: new Date('2026-11-25T05:00:00Z'),
            status: opts?.attendanceStatus === AttendanceStatus.PRESENT
              ? AppointmentStatus.COMPLETED
              : opts?.attendanceStatus === AttendanceStatus.ABSENT
                ? AppointmentStatus.NO_SHOW
                : AppointmentStatus.SCHEDULED,
            attendanceStatus: opts?.attendanceStatus ?? null,
            actualArrivalTime: opts?.actualArrivalTime ?? null,
            version: opts?.version ?? 0,
            parent: { userId: IDS.parentUser },
            attendance: opts?.attendanceStatus
              ? { id: 'att-1', status: opts.attendanceStatus, note: 'Old note' }
              : null,
            billingState: opts?.billingStatus
              ? {
                  id: 'bs-1',
                  status: opts.billingStatus,
                  activeChargeTransactionId: opts.activeChargeId ?? null,
                  chargedAmount: price ?? 0,
                  activeChargeTransaction: opts.activeChargeId ? { id: opts.activeChargeId, amount: 150_000 } : null,
                }
              : null,
          };
        }),
        count: jest.fn().mockImplementation(async (args: any) => {
          if (args?.where?.rescheduledFromId) return opts?.activeReplacements ?? 0;
          return 4;
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: IDS.appointment,
          assignmentId: IDS.assignment,
          childId: IDS.child,
          parentId: IDS.parent,
          specialistId: IDS.specialist,
          serviceId: IDS.service,
          serviceNameSnapshot: 'Massaj',
          priceSnapshot: price,
          durationMinutesSnapshot: 45,
          scheduledDate: new Date('2026-11-25T00:00:00Z'),
          scheduledLocalTime: '10:00',
          startAt: new Date('2026-11-25T05:00:00Z'),
          endAt: new Date('2026-11-25T05:45:00Z'),
          timezone: 'Asia/Tashkent',
          status: data.status,
          attendanceStatus: data.attendanceStatus,
          actualArrivalTime: data.actualArrivalTime,
          rescheduledFromId: null,
          notes: null,
          version: (opts?.version ?? 0) + 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          child: { firstName: 'Aziz', lastName: 'Aliyev' },
          specialist: { user: { fullName: 'Owner' } },
          service: { name: 'Massaj', price: 999_999, durationMinutes: 45 },
        })),
      },
      attendance: {
        upsert: jest.fn().mockImplementation(async ({ create }: any) => ({
          id: 'att-1',
          ...create,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      transaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'tx-new' }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      parentWallet: {
        findUnique: jest.fn().mockResolvedValue({ id: 'w-1', netUZS: initialNet }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({
          netUZS: initialNet + (data.netUZS.increment as bigint),
        })),
        upsert: jest.fn().mockResolvedValue({ netUZS: initialNet }),
      },
      appointmentBillingState: {
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      activityLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };

    const prisma = {
      ...tx,
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;

    const notifications = {
      create: jest.fn().mockResolvedValue({ id: 'n-1' }),
      emitRealtimeNotification: jest.fn(),
    } as unknown as NotificationsService;

    const idempotency = new IdempotencyService(prisma);
    const finance = new FinanceService(prisma, notifications, idempotency);
    const scheduling = new AppointmentSchedulingService(prisma);
    const service = new AttendanceCommitService(prisma, scheduling, finance, idempotency, notifications);
    return { service, tx, notifications };
  }

  it('rejects 409 PRICE_SNAPSHOT_MISSING when both appointment & assignment snapshots are null', async () => {
    const { service, tx } = setup({ priceSnapshot: null, assignmentPriceSnapshot: null });
    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'snap-missing-key-1' },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'PRICE_SNAPSHOT_MISSING' }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('skips ledger writes and records FREE billing state for zero-price services', async () => {
    const { service, tx } = setup({ priceSnapshot: 0, assignmentPriceSnapshot: 0, netUZS: 0n });
    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'free-present-key-1' },
      owner,
    );

    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.appointmentBillingState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ status: AppointmentBillingStatus.FREE, chargedAmount: 0 }),
      }),
    );
  });

  it('preserves completedSessions, charges, and arrival time on PRESENT->PRESENT note update', async () => {
    const originalArrival = new Date('2026-11-25T05:05:00Z');
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      actualArrivalTime: originalArrival,
      netUZS: -50_000n,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', note: 'Yaxshi mashgʻulot', expectedVersion: 1, idempotencyKey: 'note-only-key-123' },
      owner,
    );

    expect(res.appointment.version).toBe(2);
    expect(res.appointment.actualArrivalTime).toBe(originalArrival.toISOString());
    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('blocks ABSENT->PRESENT with 409 ABSENT_ALREADY_RESCHEDULED when active replacement exists', async () => {
    const { service } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      activeReplacements: 1,
    });
    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'resched-block-key-1' },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'ABSENT_ALREADY_RESCHEDULED' }),
    });
  });

  it('rejects non-owner roles (SPECIALIST/PARENT) with ForbiddenException', async () => {
    const { service } = setup();
    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'parent-denied-key1' },
        { id: IDS.parentUser, role: Role.PARENT, tokenVersion: 0 },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ConflictException).toBeDefined();
    expect(TransactionType.SESSION_CHARGE).toBeDefined();
    expect(TransactionDirection.OUT).toBeDefined();
  });

  it('rejects UNMARKED->PRESENT with 409 LEGACY_CHARGE_EXISTS when an unreversed SESSION_CHARGE exists without billingState', async () => {
    const { service, tx } = setup({ billingStatus: undefined });
    tx.transaction.findFirst.mockResolvedValueOnce({ id: 'legacy-charge-1' });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'legacy-charge-key-1' },
        owner,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'LEGACY_CHARGE_EXISTS' }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});
