/**
 * P9a.1 Regression tests — Financial Integrity
 *
 * Tests are written RED-FIRST (expected to fail before fix, pass after fix).
 *
 * Coverage:
 *   FIN-001: ABSENT -> PRESENT must check for legacy unreversed charge (same as UNMARKED -> PRESENT)
 *   FIN-002: PATCH /appointments/:id/status serializes with attendance commits (UNIT concurrency guards)
 *   FIN-003: PRESENT -> ABSENT with billingState=null must NOT decrement completedSessions
 *   G1:  Normal billing cycle UNMARKED->PRESENT->ABSENT->PRESENT
 *   G2:  ABSENT + legacy active charge -> 409 LEGACY_CHARGE_EXISTS (no new charge, no counter change)
 *   G3:  PRESENT + billingState=null -> ABSENT must fail-closed (409 BILLING_STATE_MISSING)
 *   G4:  Broken billingState invariants fail-closed (null pointer, wrong owner/appt, duplicate charge, wrong status)
 *   G5-G7: BLOCKED (require real PostgreSQL integration harness without deleteMany restriction)
 *   G8:  Same idempotency key replay returns cached result, no second charge
 *   G9:  Same key different body -> 409 IDEMPOTENCY_KEY_CONFLICT
 *   G10: Stale expectedVersion -> 409 VERSION_CONFLICT
 *   G11: Note-only update preserves wallet, charge, counter, arrival time
 *   G12: First arrival: UNMARKED -> ABSENT -> PRESENT sets arrival on first PRESENT
 *   G13: Free service: PRESENT/ABSENT/PRESENT no charge/reversal entries
 *   G14: Price snapshot immutability (service.price change never alters historical charge)
 *   G15: Shared family wallet aggregation & BigInt debt/balance arithmetic across siblings
 *   G16: DEV-002 read-only SQL checks & wallet reconciliation audit detection
 *   G17: Reversal (SESSION_CHARGE IN + reversesId) vs Refund (REFUND OUT + cumulative limit)
 *   G18: Atomicity / fail-closed boundary guards (zero partial writes on domain conflicts)
 *
 * Dalil darajasi: UNIT (Jest mock — PostgreSQL integratsiyasi deleteMany taqiqi sabab BLOCKED)
 */

import {
  AppointmentBillingStatus,
  AppointmentStatus,
  AttendanceStatus,
  ChildStatus,
  PaymentMethod,
  PrismaClient,
  Role,
  ServiceAssignmentStatus,
  ServiceStatus,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { computeNormalizedRequestHash } from '../../common/idempotency/idempotency.util';
import {
  DATA_INTEGRITY_CHECKS,
  auditParentWalletReconciliation,
} from '../../database/data-integrity.audit';
import { PrismaService } from '../../database/prisma.service';
import { FinanceService } from '../finance/finance.service';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AppointmentsService } from './appointments.service';
import { AttendanceCommitService } from './attendance-commit.service';

const IDS = {
  ownerUser: 'aa111111-1111-4111-8111-111111111111',
  specialist: 'aa222222-2222-4222-8222-222222222222',
  child: 'aa333333-3333-4333-8333-333333333333',
  parent: 'aa444444-4444-4444-8444-444444444441',
  parentUser: 'aa444444-4444-4444-8444-444444444499',
  service: 'aa555555-5555-4555-8555-555555555555',
  assignment: 'aa666666-6666-4666-8666-666666666666',
  appointment: 'aa777777-7777-4777-8777-777777777771',
};

const OWNER = { id: IDS.ownerUser, role: Role.SUPER_ADMIN, tokenVersion: 0, sessionId: 's-p9a1' };
const UNIT_PRICE = 50_000;

interface SetupOpts {
  priceSnapshot?: number | null;
  assignmentPriceSnapshot?: number | null;
  version?: number;
  attendanceStatus?: AttendanceStatus | null;
  completedSessions?: number;
  totalSessions?: number;
  billingStatus?: AppointmentBillingStatus | undefined;
  activeChargeId?: string | null;
  activeChargeAmount?: number;
  billingChargedAmount?: number | null;
  activeChargeAppointmentId?: string;
  activeChargeParentId?: string;
  activeChargeType?: TransactionType;
  activeChargeDirection?: TransactionDirection;
  activeChargeReversesId?: string | null;
  activeChargeAlreadyReversed?: boolean;
  extraActiveCharge?: boolean;
  activeReplacements?: number;
  pendingCount?: number;
  netUZS?: bigint;
  actualArrivalTime?: Date | null;
  legacyUnreversedCharge?: boolean;
  firstArrivalInAuditLog?: string | null;
}

function setup(opts: SetupOpts = {}) {
  const price =
    'priceSnapshot' in opts ? (opts.priceSnapshot ?? null) : UNIT_PRICE;
  const asgPrice =
    'assignmentPriceSnapshot' in opts
      ? (opts.assignmentPriceSnapshot ?? null)
      : UNIT_PRICE;
  const initialNet = opts.netUZS ?? 300_000n;

  const tx: Record<string, any> = {
    $executeRaw: jest.fn().mockResolvedValue(1),

    user: {
      findUnique: jest.fn().mockResolvedValue({
        status: UserStatus.ACTIVE,
        role: Role.SUPER_ADMIN,
        specialist: { id: IDS.specialist, status: SpecialistStatus.ACTIVE },
      }),
    },
    child: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: IDS.child, status: ChildStatus.ACTIVE }),
    },
    service: {
      findUnique: jest.fn().mockResolvedValue({
        id: IDS.service,
        name: 'Massaj',
        price: 999_999,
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
      findUnique: jest.fn().mockResolvedValue({
        id: 'cp-p9a1',
        parent: { user: { status: UserStatus.ACTIVE } },
      }),
    },
    idempotencyOperation: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'idem-p9a1' }),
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
        totalSessions: opts.totalSessions ?? 10,
        completedSessions: opts.completedSessions ?? 0,
        startDate: new Date('2026-11-01T00:00:00Z'),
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
        totalSessions: opts.totalSessions ?? 10,
        completedSessions: data.completedSessions,
        startDate: new Date('2026-11-01T00:00:00Z'),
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
        // First call: link lookup (parentId + assignmentId, no version)
        if (args?.select?.parentId && !args?.select?.version) {
          return {
            id: IDS.appointment,
            parentId: IDS.parent,
            assignmentId: IDS.assignment,
          };
        }
        // Full appointment read
        const attendanceStatus = opts.attendanceStatus ?? null;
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
          status:
            attendanceStatus === AttendanceStatus.PRESENT
              ? AppointmentStatus.COMPLETED
              : attendanceStatus === AttendanceStatus.ABSENT
                ? AppointmentStatus.NO_SHOW
                : AppointmentStatus.SCHEDULED,
          attendanceStatus,
          actualArrivalTime: opts.actualArrivalTime ?? null,
          version: opts.version ?? 0,
          parent: { userId: IDS.parentUser },
          attendance: attendanceStatus
            ? { id: 'att-p9a1', status: attendanceStatus, note: null }
            : null,
          billingState:
            opts.billingStatus !== undefined
              ? {
                  id: 'bs-p9a1',
                  status: opts.billingStatus,
                  activeChargeTransactionId: opts.activeChargeId ?? null,
                  chargedAmount:
                    'billingChargedAmount' in opts
                      ? (opts.billingChargedAmount ?? null)
                      : opts.activeChargeAmount ??
                        (opts.activeChargeId ? UNIT_PRICE : 0),
                  activeChargeTransaction: opts.activeChargeId
                    ? {
                        id: opts.activeChargeId,
                        amount: opts.activeChargeAmount ?? UNIT_PRICE,
                        appointmentId: opts.activeChargeAppointmentId ?? IDS.appointment,
                        parentId: opts.activeChargeParentId ?? IDS.parent,
                        type: opts.activeChargeType ?? TransactionType.SESSION_CHARGE,
                        direction: opts.activeChargeDirection ?? TransactionDirection.OUT,
                        reversesId:
                          'activeChargeReversesId' in opts
                            ? (opts.activeChargeReversesId ?? null)
                            : null,
                        reversedBy: opts.activeChargeAlreadyReversed ? [{ id: 'rev-existing' }] : [],
                      }
                    : null,
                }
              : null,
        };
      }),
      count: jest.fn().mockImplementation(async (args?: any) => {
        if (args?.where?.rescheduledFromId) return opts.activeReplacements ?? 0;
        return opts.pendingCount ?? 0;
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
        version: (opts.version ?? 0) + 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        child: { firstName: 'Aziz', lastName: 'Aliyev' },
        specialist: { user: { fullName: 'Owner' } },
        service: { name: 'Massaj', price: 999_999, durationMinutes: 45 },
      })),
    },

    attendance: {
      upsert: jest.fn().mockImplementation(async ({ create }: any) => ({
        id: 'att-p9a1',
        ...create,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
    },

    // findFirst used for: (a) legacy charge check, (b) activity log first arrival
    transaction: {
      findFirst: jest
        .fn()
        .mockImplementation(async (args?: any) => {
          if (args?.where?.id?.not) {
            return opts.extraActiveCharge ? { id: 'extra-active-charge-p9a1' } : null;
          }
          return opts.legacyUnreversedCharge ? { id: 'legacy-tx-p9a1' } : null;
        }),
      create: jest.fn().mockResolvedValue({ id: 'new-tx-p9a1' }),
    },

    parentWallet: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'wallet-p9a1', netUZS: initialNet }),
      update: jest.fn().mockImplementation(async ({ data }: any) => ({
        netUZS: initialNet + (data.netUZS?.increment as bigint ?? 0n),
      })),
      upsert: jest.fn().mockResolvedValue({ netUZS: initialNet }),
    },

    appointmentBillingState: {
      upsert: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },

    activityLog: {
      findFirst: jest.fn().mockImplementation(async () => {
        if (opts.firstArrivalInAuditLog) {
          return {
            metadata: {
              firstActualArrivalTime: opts.firstArrivalInAuditLog,
            },
          };
        }
        return null;
      }),
      create: jest.fn().mockResolvedValue({}),
    },
  };

  const prisma = {
    ...tx,
    $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
  } as unknown as PrismaService;

  const idempotency = new IdempotencyService(prisma);
  const finance = new FinanceService(prisma, undefined, idempotency);
  const scheduling = new AppointmentSchedulingService(prisma);
  const service = new AttendanceCommitService(
    prisma,
    scheduling,
    finance,
    idempotency,
  );
  return { service, tx };
}

// ─────────────────────────────────────────────────────────────────
// G1: Normal billing cycle UNMARKED -> PRESENT -> ABSENT -> PRESENT
// ─────────────────────────────────────────────────────────────────
describe('G1: Normal billing cycle', () => {
  it('UNMARKED -> PRESENT: creates SESSION_CHARGE, completedSessions +1', async () => {
    const { service, tx } = setup();
    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g1-unmarked-present-01' },
      OWNER,
    );
    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: UNIT_PRICE,
        }),
      }),
    );
    expect(tx.appointmentBillingState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: AppointmentBillingStatus.CHARGED,
          chargedAmount: UNIT_PRICE,
        }),
      }),
    );
  });

  it('PRESENT -> ABSENT (billingState=CHARGED): reverses charge, completedSessions -1', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'orig-charge-p9a1',
      activeChargeAmount: UNIT_PRICE,
      netUZS: 300_000n - BigInt(UNIT_PRICE), // 250000
    });
    const res = await service.commit(
      IDS.appointment,
      { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g1-present-absent-01' },
      OWNER,
    );
    expect(res.assignment.completedSessions).toBe(0);
    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.IN, // reversal is IN
          reversesId: 'orig-charge-p9a1',
        }),
      }),
    );
    expect(tx.appointmentBillingState.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AppointmentBillingStatus.REVERSED,
          activeChargeTransactionId: null,
        }),
      }),
    );
  });

  it('ABSENT -> PRESENT (billingState=REVERSED, no legacy charge): creates new charge', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 2,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.REVERSED,
      activeChargeId: null,
      netUZS: 300_000n,
      legacyUnreversedCharge: false,
    });
    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 2, idempotencyKey: 'g1-absent-present-01' },
      OWNER,
    );
    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
        }),
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────
// FIN-001 / G2: ABSENT + legacy active charge -> must block PRESENT
// (RED before fix: this test fails because ABSENT path lacks check)
// ─────────────────────────────────────────────────────────────────
describe('FIN-001: ABSENT -> PRESENT must check for legacy unreversed charge', () => {
  it('G2: 409 LEGACY_CHARGE_EXISTS when billingState=null but unreversed SESSION_CHARGE exists (ABSENT state)', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      completedSessions: 0,
      // billingState is undefined => null in DB (legacy appointment)
      billingStatus: undefined,
      legacyUnreversedCharge: true, // an unreversed charge exists in Transaction table
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'fin001-absent-legacy-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'LEGACY_CHARGE_EXISTS' }),
    });

    // No new charge must be created
    expect(tx.transaction.create).not.toHaveBeenCalled();
    // No billingState change
    expect(tx.appointmentBillingState.upsert).not.toHaveBeenCalled();
    expect(tx.appointmentBillingState.update).not.toHaveBeenCalled();
    // No assignment counter change
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('ABSENT -> PRESENT proceeds normally when billingState=null and NO legacy charge', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      completedSessions: 0,
      billingStatus: undefined,
      legacyUnreversedCharge: false, // no legacy charge
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'fin001-absent-no-legacy-01' },
      OWNER,
    );

    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
  });

  it('G2b: 409 BILLING_STATE_INCONSISTENT when ABSENT with billingState=REVERSED but stray unreversed SESSION_CHARGE exists', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 2,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.REVERSED,
      activeChargeId: null,
      legacyUnreversedCharge: true,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 2, idempotencyKey: 'fin001-reversed-stray-charge' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });

    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('G2c: 409 LEGACY_CHARGE_EXISTS blocks UNMARKED -> ABSENT when unreversed legacy charge lacks billingState', async () => {
    const { service, tx } = setup({
      attendanceStatus: null,
      version: 0,
      billingStatus: undefined,
      legacyUnreversedCharge: true,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 0, idempotencyKey: 'fin001-unmarked-absent-legacy' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.LEGACY_CHARGE_EXISTS }),
    });

    expect(tx.appointment.update).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// FIN-003 / G3: PRESENT -> ABSENT with billingState=null
// ─────────────────────────────────────────────────────────────────
describe('FIN-003: PRESENT -> ABSENT with billingState=null must fail-closed', () => {
  it('G3: 409 BILLING_STATE_MISSING when PRESENT but billingState=null (no reversal, no counter decrement)', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      // billingState is null — legacy appointment that was PRESENT without billingState
      billingStatus: undefined,
      activeChargeId: null,
      netUZS: 250_000n,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'fin003-present-absent-no-state-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: DomainErrorCode.BILLING_STATE_MISSING,
      }),
    });

    // No reversal transaction created
    expect(tx.transaction.create).not.toHaveBeenCalled();
    // Wallet untouched
    expect(tx.parentWallet.update).not.toHaveBeenCalled();
    // No assignment counter change
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('PRESENT -> ABSENT with billingState=CHARGED succeeds normally (reversal)', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'charge-p9a1',
      activeChargeAmount: UNIT_PRICE,
      netUZS: 250_000n,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'fin003-present-absent-normal-01' },
      OWNER,
    );
    expect(res.assignment.completedSessions).toBe(0);
    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ direction: TransactionDirection.IN, reversesId: 'charge-p9a1' }),
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────
// G8: Same idempotency key replay (committed)
// ─────────────────────────────────────────────────────────────────
describe('G8: Idempotency replay', () => {
  it('replays committed response without creating a second charge', async () => {
    const cachedResult = {
      appointment: { id: IDS.appointment, version: 1 },
      assignment: { completedSessions: 1 },
      parentAccount: { balance: 250_000, debt: 0, net: 250_000, parentId: IDS.parent },
      attendance: { id: 'att-p9a1', status: 'PRESENT' },
    };

    const { service, tx } = setup();
    // Simulate committed idempotency record
    tx.idempotencyOperation.findUnique.mockResolvedValueOnce({
      requestHash: computeNormalizedRequestHash({
        appointmentId: IDS.appointment,
        status: 'PRESENT',
        note: null,
        expectedVersion: 0,
      }),
      status: 'COMPLETED',
      result: cachedResult,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g8-replay-key-01234' },
      OWNER,
    );

    // Should return cached result, no new transaction
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
    expect(res).toEqual(cachedResult);
  });
});

// ─────────────────────────────────────────────────────────────────
// G9: Same key different body -> IDEMPOTENCY_KEY_CONFLICT
// ─────────────────────────────────────────────────────────────────
describe('G9: Same key different payload', () => {
  it('throws 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
    const { service, tx } = setup();
    // existing committed record with DIFFERENT hash
    tx.idempotencyOperation.findUnique.mockResolvedValueOnce({
      requestHash: 'completely-different-hash-aaaa',
      status: 'COMPLETED',
      result: {},
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g9-conflict-key-01234' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_CONFLICT' }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G10: Stale expectedVersion -> VERSION_CONFLICT
// ─────────────────────────────────────────────────────────────────
describe('G10: Stale version', () => {
  it('throws 409 VERSION_CONFLICT when expectedVersion does not match appointment.version', async () => {
    const { service, tx } = setup({ version: 5 }); // appointment is at version 5
    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g10-stale-version-01' }, // expects 0
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: 'VERSION_CONFLICT' }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G11: Note-only update preserves wallet, charge, counter, arrival
// ─────────────────────────────────────────────────────────────────
describe('G11: Note-only update', () => {
  it('PRESENT -> PRESENT: no new charge, counter unchanged, arrival preserved', async () => {
    const arrivalTime = new Date('2026-11-25T05:10:00Z');
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'existing-charge-01',
      actualArrivalTime: arrivalTime,
      netUZS: 250_000n,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', note: 'Yaxshi keldi', expectedVersion: 1, idempotencyKey: 'g11-note-only-01234' },
      OWNER,
    );

    expect(res.assignment.completedSessions).toBe(1);
    expect(res.appointment.actualArrivalTime).toBe(arrivalTime.toISOString());
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.parentWallet.update).not.toHaveBeenCalled();
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('ABSENT -> ABSENT: no reversal, counter unchanged', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.REVERSED,
      netUZS: 300_000n,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'ABSENT', note: 'Xabar berdi', expectedVersion: 1, idempotencyKey: 'g11-absent-note-01234' },
      OWNER,
    );

    expect(res.assignment.completedSessions).toBe(0);
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.parentWallet.update).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G12: First arrival: UNMARKED -> ABSENT -> PRESENT
// ─────────────────────────────────────────────────────────────────
describe('G12: First arrival time semantics', () => {
  it('ABSENT -> PRESENT: restores firstActualArrivalTime from audit log', async () => {
    const firstArrival = '2026-11-25T05:08:00.000Z';
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 2,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.REVERSED,
      actualArrivalTime: null, // cleared on ABSENT
      firstArrivalInAuditLog: firstArrival,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 2, idempotencyKey: 'g12-arrival-restore-01' },
      OWNER,
    );

    // actualArrivalTime should be restored from audit log
    expect(res.appointment.actualArrivalTime).toBe(firstArrival);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
  });

  it('UNMARKED -> PRESENT: sets arrival to now (no prior audit entry)', async () => {
    const before = new Date();
    const { service } = setup({ actualArrivalTime: null });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g12-first-arrival-01234' },
      OWNER,
    );

    const arrived = new Date(res.appointment.actualArrivalTime!);
    expect(arrived.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });
});

// ─────────────────────────────────────────────────────────────────
// G13: Free service: no charge/reversal entries, counter correct
// ─────────────────────────────────────────────────────────────────
describe('G13: Free service (priceSnapshot = 0)', () => {
  it('PRESENT on free service: completedSessions +1, no Transaction.create', async () => {
    const { service, tx } = setup({ priceSnapshot: 0, assignmentPriceSnapshot: 0, netUZS: 0n });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g13-free-present-01234' },
      OWNER,
    );

    expect(res.assignment.completedSessions).toBe(1);
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.appointmentBillingState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ status: AppointmentBillingStatus.FREE }),
      }),
    );
  });

  it('PRESENT -> ABSENT on free service: completedSessions -1, billingAction=UNBILLED, no reversal tx', async () => {
    const { service, tx } = setup({
      priceSnapshot: 0,
      assignmentPriceSnapshot: 0,
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.FREE,
      activeChargeId: null,
      netUZS: 0n,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g13-free-absent-01234' },
      OWNER,
    );

    expect(res.assignment.completedSessions).toBe(0);
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G4: Broken billingState invariants fail-closed
// ─────────────────────────────────────────────────────────────────
describe('G4: Broken billingState invariants fail-closed', () => {
  it('G4a: CHARGED without activeChargeTransaction pointer -> 409 BILLING_STATE_INCONSISTENT on PRESENT->ABSENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: null,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4a-missing-pointer-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('G4b: CHARGED pointer belonging to wrong appointment or parent -> 409 BILLING_STATE_INCONSISTENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'foreign-tx-01',
      activeChargeAppointmentId: '99999999-9999-4999-8999-999999999999',
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4b-wrong-appt-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('G4c: CHARGED pointer already reversed in ledger -> 409 BILLING_STATE_INCONSISTENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'already-rev-tx-01',
      activeChargeAlreadyReversed: true,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4c-already-reversed-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('G4d: CHARGED pointer with second unreversed charge on same appointment -> 409 BILLING_STATE_INCONSISTENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'orig-tx-01',
      extraActiveCharge: true,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4d-extra-charge-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('G4e: CHARGED status with mismatched chargedAmount -> 409 BILLING_STATE_INCONSISTENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'orig-tx-02',
      activeChargeAmount: 50_000,
      billingChargedAmount: 80_000,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4e-amount-mismatch-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('G4f: PRESENT -> ABSENT when billingState is already REVERSED -> 409 BILLING_STATE_INCONSISTENT (no silent decrement)', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.REVERSED,
      activeChargeId: null,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g4f-present-reversed-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('G4g: ABSENT -> PRESENT when billingState is unexpectedly CHARGED -> 409 BILLING_STATE_INCONSISTENT', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'stray-charge-01',
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'g4g-absent-charged-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// FIN-002: AppointmentsService.updateStatus concurrency guards (UNIT)
// Real concurrent PG tests G5-G7 are BLOCKED due to deleteMany rule.
// ─────────────────────────────────────────────────────────────────
describe('FIN-002: AppointmentsService.updateStatus serialization & race guards (UNIT)', () => {
  interface StatusMockOpts {
    status?: AppointmentStatus;
    attendanceStatus?: AttendanceStatus | null;
    hasAttendance?: boolean;
    billingStatus?: AppointmentBillingStatus | null;
    updateCount?: number;
    rereadAttendanceStatus?: AttendanceStatus | null;
    version?: number;
  }

  function buildAppointmentsStatusService(mockOpts: StatusMockOpts = {}) {
    const callOrder: string[] = [];
    const currentStatus = mockOpts.status ?? AppointmentStatus.SCHEDULED;
    const txMock = {
      $executeRaw: jest.fn(async () => {
        callOrder.push('advisory_lock');
        return 1;
      }),
      appointment: {
        findUnique: jest.fn(async (args?: { select?: { attendanceStatus?: boolean; version?: boolean; scheduledDate?: boolean } }) => {
          callOrder.push('appointment_read');
          if (args?.select && !args.select.version && args.select.attendanceStatus) {
            return {
              attendanceStatus: mockOpts.rereadAttendanceStatus ?? null,
              attendance: mockOpts.rereadAttendanceStatus ? { id: 'att-race' } : null,
            };
          }
          if (args?.select?.scheduledDate) {
            return {
              id: IDS.appointment,
              assignmentId: IDS.assignment,
              childId: IDS.child,
              parentId: IDS.parent,
              specialistId: IDS.specialist,
              serviceId: IDS.service,
              serviceNameSnapshot: 'Massaj',
              priceSnapshot: UNIT_PRICE,
              durationMinutesSnapshot: 45,
              scheduledDate: new Date('2026-11-25T00:00:00Z'),
              scheduledLocalTime: '10:00',
              startAt: new Date('2026-11-25T05:00:00Z'),
              endAt: new Date('2026-11-25T05:45:00Z'),
              timezone: 'Asia/Tashkent',
              status: AppointmentStatus.CANCELLED,
              attendanceStatus: null,
              actualArrivalTime: null,
              rescheduledFromId: null,
              notes: null,
              version: (mockOpts.version ?? 0) + 1,
              createdAt: new Date(),
              updatedAt: new Date(),
              child: { firstName: 'Aziz', lastName: 'Aliyev' },
              specialist: { user: { fullName: 'Owner' } },
              service: { name: 'Massaj', price: UNIT_PRICE, durationMinutes: 45 },
            };
          }
          return {
            id: IDS.appointment,
            specialistId: IDS.specialist,
            status: currentStatus,
            attendanceStatus: mockOpts.attendanceStatus ?? null,
            version: mockOpts.version ?? 0,
            attendance: mockOpts.hasAttendance ? { id: 'att-existing' } : null,
            billingState: mockOpts.billingStatus ? { status: mockOpts.billingStatus } : null,
          };
        }),
        updateMany: jest.fn(async () => {
          callOrder.push('appointment_updateMany');
          return { count: mockOpts.updateCount ?? 1 };
        }),
      },
      specialist: {
        findUnique: jest.fn().mockResolvedValue({ id: IDS.specialist }),
      },
    };

    const prismaMock = {
      ...txMock,
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>, txOpts?: { isolationLevel?: string }) => {
        callOrder.push(`tx:${txOpts?.isolationLevel ?? 'default'}`);
        return cb(txMock);
      }),
    } as unknown as PrismaService;

    const scheduling = new AppointmentSchedulingService(prismaMock);
    const idempotency = new IdempotencyService(prismaMock);
    const service = new AppointmentsService(prismaMock, scheduling, idempotency);
    return { service, txMock, callOrder };
  }

  it('runs inside Serializable transaction and acquires 3_appointment advisory lock BEFORE reading appointment', async () => {
    const { service, txMock, callOrder } = buildAppointmentsStatusService();
    const res = await service.updateStatus(IDS.appointment, AppointmentStatus.CANCELLED, OWNER);

    expect(res.status).toBe(AppointmentStatus.CANCELLED);
    expect(callOrder[0]).toBe('tx:Serializable');
    expect(callOrder[1]).toBe('advisory_lock');
    expect(callOrder[2]).toBe('appointment_read');
    expect(callOrder[3]).toBe('appointment_updateMany');
    expect(txMock.appointment.updateMany).toHaveBeenCalledWith({
      where: {
        id: IDS.appointment,
        version: 0,
        status: AppointmentStatus.SCHEDULED,
        attendanceStatus: null,
      },
      data: {
        status: AppointmentStatus.CANCELLED,
        version: { increment: 1 },
      },
    });
  });

  it('rejects cancellation with 409 ATTENDANCE_ALREADY_COMMITTED if attendance was committed while waiting on lock', async () => {
    const { service, txMock } = buildAppointmentsStatusService({
      status: AppointmentStatus.COMPLETED,
      attendanceStatus: AttendanceStatus.PRESENT,
      hasAttendance: true,
    });

    await expect(
      service.updateStatus(IDS.appointment, AppointmentStatus.CANCELLED, OWNER),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED }),
    });
    expect(txMock.appointment.updateMany).not.toHaveBeenCalled();
  });

  it('rejects cancellation with 409 BILLING_STATE_INCONSISTENT if appointment has CHARGED billingState', async () => {
    const { service, txMock } = buildAppointmentsStatusService({
      status: AppointmentStatus.SCHEDULED,
      attendanceStatus: null,
      billingStatus: AppointmentBillingStatus.CHARGED,
    });

    await expect(
      service.updateStatus(IDS.appointment, AppointmentStatus.CANCELLED, OWNER),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.BILLING_STATE_INCONSISTENT }),
    });
    expect(txMock.appointment.updateMany).not.toHaveBeenCalled();
  });

  it('never overwrites COMPLETED -> CANCELLED when conditional updateMany detects interleaved commit (count=0)', async () => {
    const { service } = buildAppointmentsStatusService({
      status: AppointmentStatus.SCHEDULED,
      attendanceStatus: null,
      updateCount: 0,
      rereadAttendanceStatus: AttendanceStatus.PRESENT,
    });

    await expect(
      service.updateStatus(IDS.appointment, AppointmentStatus.CANCELLED, OWNER),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED }),
    });
  });

  it('throws 409 VERSION_CONFLICT when conditional updateMany sees count=0 due to another non-attendance mutation', async () => {
    const { service } = buildAppointmentsStatusService({
      status: AppointmentStatus.SCHEDULED,
      attendanceStatus: null,
      updateCount: 0,
      rereadAttendanceStatus: null,
    });

    await expect(
      service.updateStatus(IDS.appointment, AppointmentStatus.CANCELLED, OWNER),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.VERSION_CONFLICT }),
    });
  });
});

// ─────────────────────────────────────────────────────────────────
// G14: Price snapshot immutability
// ─────────────────────────────────────────────────────────────────
describe('G14: Price snapshot immutability', () => {
  it('charges immutable appointment.priceSnapshot (50k) even when live service.price mutated to 999,999', async () => {
    const { service, tx } = setup({
      priceSnapshot: 50_000,
      assignmentPriceSnapshot: 50_000,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g14-snapshot-immutable-01' },
      OWNER,
    );

    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 50_000 }),
      }),
    );
    expect(res.parentAccount.net).toBe(250_000);
  });

  it('falls back to assignment.priceSnapshot when appointment.priceSnapshot is null (never service.price)', async () => {
    const { service, tx } = setup({
      priceSnapshot: null,
      assignmentPriceSnapshot: 75_000,
    });

    const res = await service.commit(
      IDS.appointment,
      { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g14-snapshot-fallback-01' },
      OWNER,
    );

    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 75_000 }),
      }),
    );
    expect(res.parentAccount.net).toBe(225_000);
  });
});

// ─────────────────────────────────────────────────────────────────
// G15: Multi-child family wallet aggregation & BigInt debt math
// ─────────────────────────────────────────────────────────────────
describe('G15: Shared family wallet aggregation & BigInt debt math', () => {
  it('computes net, balance, and debt accurately across negative/positive debt boundary via FinanceService', async () => {
    let walletNet = 100_000n;
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      parentWallet: {
        findUnique: jest.fn(async () => ({ id: 'w-g15', netUZS: walletNet })),
        update: jest.fn(async ({ data }: { data: { netUZS: { increment: bigint } } }) => {
          walletNet += data.netUZS.increment;
          return { netUZS: walletNet };
        }),
      },
    };
    const prismaMock = tx as unknown as PrismaService;
    const finance = new FinanceService(prismaMock);

    // Child 1 session charge -150,000 -> net -50,000 (balance=0, debt=50,000)
    const afterChild1 = await finance.applyWalletDeltaTx(
      tx as unknown as PrismaService,
      IDS.parent,
      -150_000n,
      'tx-child1',
    );
    expect(afterChild1).toEqual({
      parentId: IDS.parent,
      net: -50_000,
      balance: 0,
      debt: 50_000,
    });

    // Sibling (Child 2) session charge -80,000 on same family wallet -> net -130,000 (debt=130,000)
    const afterChild2 = await finance.applyWalletDeltaTx(
      tx as unknown as PrismaService,
      IDS.parent,
      -80_000n,
      'tx-child2',
    );
    expect(afterChild2).toEqual({
      parentId: IDS.parent,
      net: -130_000,
      balance: 0,
      debt: 130_000,
    });

    // Family top-up +200,000 -> net +70,000 (balance=70,000, debt=0)
    const afterTopUp = await finance.applyWalletDeltaTx(
      tx as unknown as PrismaService,
      IDS.parent,
      200_000n,
      'tx-topup',
    );
    expect(afterTopUp).toEqual({
      parentId: IDS.parent,
      net: 70_000,
      balance: 70_000,
      debt: 0,
    });
  });

  it('rejects future paidAt on topUpWallet without writing ledger or wallet', async () => {
    const prismaMock = {
      user: { findUnique: jest.fn().mockResolvedValue({ status: UserStatus.ACTIVE, role: Role.SUPER_ADMIN }) },
      payment: { create: jest.fn() },
      transaction: { create: jest.fn() },
    } as unknown as PrismaService;
    const finance = new FinanceService(prismaMock, undefined, new IdempotencyService(prismaMock));
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    await expect(
      finance.topUpWallet(
        {
          parentId: IDS.parent,
          amount: 100_000,
          method: PaymentMethod.CASH,
          paidAt: tomorrow,
          idempotencyKey: 'g15-future-date-01',
        },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: DomainErrorCode.INVALID_DATE }),
    });
    expect(prismaMock.payment.create).not.toHaveBeenCalled();
    expect(prismaMock.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G16: DEV-002 billing integrity SQL checks & wallet audit
// ─────────────────────────────────────────────────────────────────
describe('G16: DEV-002 data-integrity audit & reconciliation checks', () => {
  it('registers all DEV-002 billing & integrity checks with unique names and bounded LIMIT 100 SQL', () => {
    const names = DATA_INTEGRITY_CHECKS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);

    const expectedChecks = [
      'parentWalletLedgerMismatches',
      'coldParentsWithUnmaterializedWallets',
      'multipleActiveChargesPerAppointment',
      'billingStateChargedInconsistencies',
      'billingStateNonChargedWithActiveCharge',
      'invalidSessionChargeReversals',
      'assignmentCompletedSessionsMismatches',
      'cancelledAppointmentWithActiveCharge',
      'legacyChargeWithoutBillingState',
      'excessPaymentRefunds',
      'orphanOrInvalidRefundRows',
    ];
    for (const checkName of expectedChecks) {
      expect(names).toContain(checkName);
    }

    for (const check of DATA_INTEGRITY_CHECKS) {
      const sql = check.query.strings.join(' ');
      expect(sql).toContain('LIMIT 100');
      expect(sql).toContain('AS identifier');
      expect(sql).toContain('AS total');
    }
  });

  it('auditParentWalletReconciliation reports wallet mismatches and unmaterialized cold parent count', async () => {
    const fakePrisma = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          { parentId: IDS.parent, walletNetUZS: '100000', ledgerNetUZS: '50000' },
        ])
        .mockResolvedValueOnce([{ total: 2 }]),
    } as unknown as PrismaClient;

    const report = await auditParentWalletReconciliation(fakePrisma);
    expect(report).toEqual({
      mismatches: [{ parentId: IDS.parent, walletNetUZS: '100000', ledgerNetUZS: '50000' }],
      coldParentsWithTransactions: 2,
    });
  });

  it('does NOT reference deleted or nonexistent table models in new DEV-002 SQL queries', () => {
    const dev002Checks = DATA_INTEGRITY_CHECKS.filter((c) =>
      [
        'multipleActiveChargesPerAppointment',
        'billingStateChargedInconsistencies',
        'billingStateNonChargedWithActiveCharge',
        'invalidSessionChargeReversals',
        'assignmentCompletedSessionsMismatches',
        'cancelledAppointmentWithActiveCharge',
        'legacyChargeWithoutBillingState',
        'excessPaymentRefunds',
        'orphanOrInvalidRefundRows',
      ].includes(c.name),
    );
    expect(dev002Checks).toHaveLength(9);
    for (const check of dev002Checks) {
      const sql = check.query.strings.join(' ');
      expect(sql).not.toMatch(/DELETE\s+FROM|DROP\s+|TRUNCATE\s+|UPDATE\s+/i);
    }
  });
});

// ─────────────────────────────────────────────────────────────────
// G17: Reversal vs Refund domain semantics
// ─────────────────────────────────────────────────────────────────
describe('G17: Reversal vs Refund separation', () => {
  it('attendance PRESENT->ABSENT creates SESSION_CHARGE(IN, reversesId) and never REFUND', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 1,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'charge-g17-orig',
      activeChargeAmount: 50_000,
    });

    await service.commit(
      IDS.appointment,
      { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g17-reversal-not-refund-01' },
      OWNER,
    );

    expect(tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.IN,
          reversesId: 'charge-g17-orig',
          amount: 50_000,
        }),
      }),
    );
  });

  it('FinanceService.refund enforces cumulative REFUND_LIMIT_EXCEEDED without ledger writes', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'idem-refund-1' }),
        update: jest.fn(),
      },
      payment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pay-g17-1',
          parentId: IDS.parent,
          childId: null,
          amount: 100_000,
          parent: { userId: IDS.parentUser },
        }),
      },
      transaction: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 70_000 } }),
        create: jest.fn(),
      },
    };
    const prismaMock = {
      ...tx,
      user: {
        findUnique: jest.fn().mockResolvedValue({ status: UserStatus.ACTIVE, role: Role.SUPER_ADMIN }),
      },
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;

    const finance = new FinanceService(prismaMock, undefined, new IdempotencyService(prismaMock));
    await expect(
      finance.refund(
        'pay-g17-1',
        { amount: 40_000, idempotencyKey: 'g17-refund-over-limit-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: expect.objectContaining({ code: DomainErrorCode.REFUND_LIMIT_EXCEEDED }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────
// G18: Atomicity / fail-closed boundary guards
// ─────────────────────────────────────────────────────────────────
describe('G18: Atomicity & boundary conflict guards', () => {
  it('blocks PRESENT->ABSENT with 409 CONFLICT when completedSessions is already 0', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.PRESENT,
      version: 1,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.CHARGED,
      activeChargeId: 'charge-zero-counter',
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'ABSENT', expectedVersion: 1, idempotencyKey: 'g18-zero-counter-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.CONFLICT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.serviceAssignment.update).not.toHaveBeenCalled();
  });

  it('blocks negative priceSnapshot with 409 CONFLICT without wallet mutation', async () => {
    const { service, tx } = setup({ priceSnapshot: -100, assignmentPriceSnapshot: -100 });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g18-negative-price-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.CONFLICT }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('blocks ABSENT->PRESENT with 409 ABSENT_ALREADY_RESCHEDULED when active replacement exists', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      completedSessions: 0,
      billingStatus: AppointmentBillingStatus.REVERSED,
      activeReplacements: 1,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'g18-rescheduled-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.ABSENT_ALREADY_RESCHEDULED }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('blocks ABSENT->PRESENT with 409 ASSIGNMENT_CAPACITY_EXCEEDED when sibling pending reservations fill quota', async () => {
    const { service, tx } = setup({
      attendanceStatus: AttendanceStatus.ABSENT,
      version: 1,
      totalSessions: 3,
      completedSessions: 1,
      pendingCount: 2, // 1 completed + 1 (this) + 2 pending = 4 > 3
      billingStatus: AppointmentBillingStatus.REVERSED,
    });

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 1, idempotencyKey: 'g18-cap-exceeded-01' },
        OWNER,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED }),
    });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('propagates mid-transaction DB errors without marking idempotency COMPLETE', async () => {
    const { service, tx } = setup();
    tx.appointmentBillingState.upsert.mockRejectedValueOnce(new Error('DB_WRITE_FAILURE'));

    await expect(
      service.commit(
        IDS.appointment,
        { status: 'PRESENT', expectedVersion: 0, idempotencyKey: 'g18-mid-tx-error-01' },
        OWNER,
      ),
    ).rejects.toThrow('DB_WRITE_FAILURE');
    expect(tx.idempotencyOperation.update).not.toHaveBeenCalled();
  });
});
