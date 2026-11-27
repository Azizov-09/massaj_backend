import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AppointmentStatus,
  AppointmentBillingStatus,
  PrismaClient,
  Role,
  SpecialistStatus,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { assertSafeCliTarget } from '../../scripts/lib/cli-guard';
import { linkOwnerSpecialist, parseWorkingDaysOption } from '../../scripts/link-owner-specialist';
import {
  backfillBillingState,
  planBillingStateBackfill,
} from '../../scripts/backfill-billing-state';
import {
  backfillWalletOpening,
  computeParentWalletSnapshots,
} from '../../scripts/backfill-wallet-opening';
import {
  backfillAssessmentScores,
  parseExactScore1To5,
} from '../../scripts/backfill-assessment-scores';
import {
  backfillAppointmentSchedule,
  planAppointmentScheduleBackfill,
  toTashkentCalendarDateUtc,
} from '../../scripts/backfill-appointment-schedule';
import { assertP3bIntegrationDatabaseUrl } from './run-db-integration';

describe('Part C Backfill CLI Guards and Reconciliation Docs', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/massaj_staging',
  };

  describe('CLI target safety guard (assertSafeCliTarget)', () => {
    it('defaults to dry-run and accepts matching --confirm-db and --confirm-host', () => {
      const cfg = assertSafeCliTarget(
        ['--confirm-db=massaj_staging', '--confirm-host=localhost'],
        baseEnv,
      );
      expect(cfg.dryRun).toBe(true);
      expect(cfg.apply).toBe(false);
      expect(cfg.databaseName).toBe('massaj_staging');
      expect(cfg.host).toBe('localhost');
    });

    it('rejects production NODE_ENV, production DB/host names, mismatched confirmations, and conflicting flags', () => {
      expect(() =>
        assertSafeCliTarget(['--confirm-db=massaj_staging', '--confirm-host=localhost'], {
          ...baseEnv,
          NODE_ENV: 'production',
        }),
      ).toThrow('production');

      expect(() =>
        assertSafeCliTarget(['--confirm-db=massaj_prod', '--confirm-host=localhost'], {
          ...baseEnv,
          DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/massaj_prod',
        }),
      ).toThrow('production safety guard');

      expect(() =>
        assertSafeCliTarget(['--confirm-db=main', '--confirm-host=localhost'], {
          ...baseEnv,
          DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/main',
        }),
      ).toThrow('production safety guard');

      expect(() =>
        assertSafeCliTarget(['--confirm-db=postgres', '--confirm-host=localhost'], {
          ...baseEnv,
          DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/postgres',
        }),
      ).toThrow('production safety guard');

      expect(() =>
        assertSafeCliTarget(['--confirm-db=wrong_db', '--confirm-host=localhost'], baseEnv),
      ).toThrow('Database confirmation mismatch');

      expect(() =>
        assertSafeCliTarget(['--confirm-db=massaj_staging', '--confirm-host=remote'], baseEnv),
      ).toThrow('Host confirmation mismatch');

      expect(() =>
        assertSafeCliTarget(
          ['--apply', '--dry-run', '--confirm-db=massaj_staging', '--confirm-host=localhost'],
          baseEnv,
        ),
      ).toThrow('Cannot pass both --apply and --dry-run');
    });
  });

  describe('linkOwnerSpecialist', () => {
    it('looks up strictly by ownerUserId, blocks missing specialization, and is idempotent when linked', async () => {
      const mockPrisma: any = {
        user: { findUnique: jest.fn() },
        specialist: { findUnique: jest.fn(), create: jest.fn() },
        activityLog: { create: jest.fn() },
        $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
      };

      mockPrisma.user.findUnique.mockResolvedValue({
        id: '10000000-0000-4000-8000-000000000001',
        fullName: 'Owner',
        role: Role.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
      });
      mockPrisma.specialist.findUnique.mockResolvedValue(null);

      const blocked = await linkOwnerSpecialist(mockPrisma as PrismaClient, {
        ownerUserId: '10000000-0000-4000-8000-000000000001',
        specialization: undefined,
        experienceYears: 0,
        workingDays: [1, 2, 3, 4, 5],
        apply: true,
      });
      expect(blocked.status).toBe('BLOCKED');
      expect(mockPrisma.specialist.create).not.toHaveBeenCalled();

      mockPrisma.specialist.findUnique.mockResolvedValue({
        id: '30000000-0000-4000-8000-000000000001',
        specialization: 'Pediatrics',
        status: SpecialistStatus.ACTIVE,
      });
      const alreadyLinked = await linkOwnerSpecialist(mockPrisma as PrismaClient, {
        ownerUserId: '10000000-0000-4000-8000-000000000001',
        specialization: 'Pediatrics',
        experienceYears: 5,
        workingDays: [1, 2, 3, 4, 5],
        apply: true,
      });
      expect(alreadyLinked.status).toBe('ALREADY_LINKED');
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: '10000000-0000-4000-8000-000000000001' },
        select: { id: true, fullName: true, role: true, status: true },
      });
    });

    it('validates ISO workingDays 1..7 for Specialist.workingDays', () => {
      expect(parseWorkingDaysOption(undefined)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(parseWorkingDaysOption('5,1,3,1')).toEqual([1, 3, 5]);
      expect(() => parseWorkingDaysOption('0,1')).toThrow('between 1 and 7');
    });
  });

  describe('backfillWalletOpening', () => {
    it('computes netUZS solely from ledger transactions without double-counting and blocks on Payment mismatch', async () => {
      const snapshot = computeParentWalletSnapshots(
        ['p1', 'p2'],
        [
          {
            id: 'tx-1',
            parentId: 'p1',
            type: TransactionType.PAYMENT,
            direction: TransactionDirection.IN,
            amount: 500_000,
            createdAt: new Date('2026-10-01T00:00:00Z'),
          },
          {
            id: 'tx-2',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 150_000,
            createdAt: new Date('2026-10-02T00:00:00Z'),
          },
          {
            id: 'tx-exp',
            parentId: 'p1',
            type: TransactionType.EXPENSE,
            direction: TransactionDirection.OUT,
            amount: 99_000,
            createdAt: new Date('2026-10-03T00:00:00Z'),
          },
        ],
        [{ parentId: 'p1', netUZS: 500_000n, lastTransactionId: 'tx-1' }],
      );

      expect(snapshot.beforeTotalNetUZS).toBe(500_000n);
      expect(snapshot.afterTotalNetUZS).toBe(350_000n);
      expect(snapshot.items[0]).toEqual({
        parentId: 'p1',
        beforeNetUZS: '500000',
        afterNetUZS: '350000',
        deltaUZS: '-150000',
        transactionCount: 2,
        lastTransactionId: 'tx-2',
        action: 'UPDATE',
      });
      expect(snapshot.items[1]).toEqual({
        parentId: 'p2',
        beforeNetUZS: null,
        afterNetUZS: '0',
        deltaUZS: '0',
        transactionCount: 0,
        lastTransactionId: null,
        action: 'CREATE',
      });

      const mockPrisma: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ paymentId: 'bad-pay-1' }]),
      };
      await expect(backfillWalletOpening(mockPrisma as PrismaClient, false)).rejects.toThrow(
        'BLOCKED: Payment <-> PAYMENT ledger mismatch',
      );
    });
  });

  describe('backfillAssessmentScores', () => {
    it('converts only exact "1".."5" strings and treats prose/ambiguous strings as unknown', async () => {
      expect(parseExactScore1To5(' 4 ')).toBe(4);
      expect(parseExactScore1To5('1')).toBe(1);
      expect(parseExactScore1To5('5')).toBe(5);
      expect(parseExactScore1To5('4/5')).toBeNull();
      expect(parseExactScore1To5('0')).toBeNull();
      expect(parseExactScore1To5('6')).toBeNull();
      expect(parseExactScore1To5('Yaxshi dinamika')).toBeNull();

      const mockPrisma: any = {
        assessment: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'asmt-1',
              movement: '4',
              coordination: 'Good progress',
              flexibility: null,
              activityTolerance: '5',
              sessionResponse: '3/5',
              movementScore: null,
              coordinationScore: null,
              flexibilityScore: null,
              activityToleranceScore: null,
              sessionResponseScore: null,
            },
          ]),
          update: jest.fn(),
        },
        $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
      };

      const dryRunResult = await backfillAssessmentScores(mockPrisma as PrismaClient, false);
      expect(dryRunResult.rowsWithExactScores).toBe(1);
      expect(dryRunResult.convertedFields).toBe(2);
      expect(dryRunResult.unknownFields).toBe(2);
      expect(mockPrisma.assessment.update).not.toHaveBeenCalled();
    });
  });

  it('keeps docs/migration-and-reconciliation.md SQL blocks strictly read-only', () => {
    const doc = readFileSync(join(process.cwd(), 'docs/migration-and-reconciliation.md'), 'utf8');
    const sqlBlocks = Array.from(doc.matchAll(/```sql\r?\n([\s\S]*?)```/g)).map((m) => m[1] ?? '');
    expect(sqlBlocks.length).toBeGreaterThanOrEqual(12);
    for (const sql of sqlBlocks) {
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE)\b/i);
    }
  });

  describe('backfillAppointmentSchedule', () => {
    it('computes Asia/Tashkent calendar date and leaves ambiguous 2-guardian appointments in BLOCKED without guessing', async () => {
      // 2026-10-05T19:30:00Z == 2026-10-06 00:30 Asia/Tashkent
      expect(toTashkentCalendarDateUtc(new Date('2026-10-05T19:30:00Z')).toISOString()).toBe(
        '2026-10-06T00:00:00.000Z',
      );

      const plan = planAppointmentScheduleBackfill(
        [
          {
            id: 'appt-clear',
            childId: 'child-1',
            parentId: 'parent-1',
            startAt: new Date('2026-10-05T19:30:00Z'),
            scheduledDate: null,
            timezone: 'Asia/Tashkent',
          },
          {
            id: 'appt-ambiguous',
            childId: 'child-3',
            parentId: 'parent-1',
            startAt: new Date('2026-10-10T10:00:00Z'),
            scheduledDate: null,
            timezone: 'Asia/Tashkent',
          },
          {
            id: 'appt-already',
            childId: 'child-1',
            parentId: 'parent-1',
            startAt: new Date('2026-10-11T10:00:00Z'),
            scheduledDate: new Date('2026-10-11T00:00:00Z'),
            timezone: 'Asia/Tashkent',
          },
        ],
        [
          { childId: 'child-1', parentId: 'parent-1', isPrimary: true },
          { childId: 'child-3', parentId: 'parent-1', isPrimary: false },
          { childId: 'child-3', parentId: 'parent-2', isPrimary: false },
        ],
      );

      expect(plan.updates).toEqual([
        {
          appointmentId: 'appt-clear',
          parentId: 'parent-1',
          scheduledDate: new Date('2026-10-06T00:00:00.000Z'),
          timezone: 'Asia/Tashkent',
        },
      ]);
      expect(plan.blocked).toHaveLength(1);
      expect(plan.blocked[0]?.appointmentId).toBe('appt-ambiguous');
      expect(plan.skippedAlreadyScheduled).toBe(1);

      const mockPrisma: any = {
        appointment: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'appt-clear',
              childId: 'child-1',
              parentId: 'parent-1',
              startAt: new Date('2026-10-05T19:30:00Z'),
              scheduledDate: null,
              timezone: 'Asia/Tashkent',
            },
          ]),
          update: jest.fn(),
        },
        childParent: {
          findMany: jest.fn().mockResolvedValue([{ childId: 'child-1', parentId: 'parent-1', isPrimary: true }]),
        },
        $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
      };

      const dryRun = await backfillAppointmentSchedule(mockPrisma as PrismaClient, false);
      expect(dryRun.updatedCount).toBe(1);
      expect(mockPrisma.appointment.update).not.toHaveBeenCalled();

      const applied = await backfillAppointmentSchedule(mockPrisma as PrismaClient, true);
      expect(applied.updatedCount).toBe(1);
      expect(mockPrisma.appointment.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('backfillBillingState', () => {
    it('creates AppointmentBillingState only for unambiguous single active charges and isolates ambiguous rows in BLOCKED', async () => {
      const t1 = new Date('2026-10-01T10:00:00Z');
      const t2 = new Date('2026-10-02T10:00:00Z');
      const plan = planBillingStateBackfill(
        [
          { id: 'appt-clear', parentId: 'p1', status: AppointmentStatus.COMPLETED, hasBillingState: false },
          { id: 'appt-dup', parentId: 'p1', status: AppointmentStatus.COMPLETED, hasBillingState: false },
          { id: 'appt-cancelled', parentId: 'p1', status: AppointmentStatus.CANCELLED, hasBillingState: false },
          { id: 'appt-rev-only', parentId: 'p1', status: AppointmentStatus.NO_SHOW, hasBillingState: false },
          { id: 'appt-existing', parentId: 'p1', status: AppointmentStatus.COMPLETED, hasBillingState: true },
        ],
        [
          {
            id: 'tx-clear',
            appointmentId: 'appt-clear',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 150_000,
            reversesId: null,
            createdAt: t1,
          },
          {
            id: 'tx-dup-1',
            appointmentId: 'appt-dup',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 150_000,
            reversesId: null,
            createdAt: t1,
          },
          {
            id: 'tx-dup-2',
            appointmentId: 'appt-dup',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 150_000,
            reversesId: null,
            createdAt: t2,
          },
          {
            id: 'tx-cancel',
            appointmentId: 'appt-cancelled',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 120_000,
            reversesId: null,
            createdAt: t1,
          },
          {
            id: 'tx-rev-orig',
            appointmentId: 'appt-rev-only',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.OUT,
            amount: 100_000,
            reversesId: null,
            createdAt: t1,
          },
          {
            id: 'tx-rev-in',
            appointmentId: 'appt-rev-only',
            parentId: 'p1',
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.IN,
            amount: 100_000,
            reversesId: 'tx-rev-orig',
            createdAt: t2,
          },
        ],
      );

      expect(plan.creates).toEqual([
        {
          appointmentId: 'appt-clear',
          status: AppointmentBillingStatus.CHARGED,
          activeChargeTransactionId: 'tx-clear',
          lastTransactionId: 'tx-clear',
          chargedAmount: 150_000,
        },
      ]);
      expect(plan.skippedExisting).toBe(1);
      expect(plan.blocked.map((b) => b.appointmentId)).toEqual(['appt-dup', 'appt-cancelled', 'appt-rev-only']);

      const mockPrisma: any = {
        appointment: {
          findMany: jest.fn().mockResolvedValue([
            { id: 'appt-clear', parentId: 'p1', status: AppointmentStatus.COMPLETED, billingState: null },
          ]),
        },
        transaction: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'tx-clear',
              appointmentId: 'appt-clear',
              parentId: 'p1',
              type: TransactionType.SESSION_CHARGE,
              direction: TransactionDirection.OUT,
              amount: 150_000,
              reversesId: null,
              createdAt: t1,
            },
          ]),
        },
        appointmentBillingState: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'bs-1' }),
        },
        $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
      };

      const dryRun = await backfillBillingState(mockPrisma as PrismaClient, false);
      expect(dryRun.plannedCreates).toBe(1);
      expect(dryRun.created).toBe(0);
      expect(mockPrisma.appointmentBillingState.create).not.toHaveBeenCalled();

      const applied = await backfillBillingState(mockPrisma as PrismaClient, true);
      expect(applied.created).toBe(1);
      expect(mockPrisma.appointmentBillingState.create).toHaveBeenCalledTimes(1);
    });

    it('routes COMPLETED/PRESENT appointments without billingState or SESSION_CHARGE into reviewRequired and never infers FREE or charges', () => {
      const plan = planBillingStateBackfill(
        [
          {
            id: 'appt-present-no-charge',
            parentId: 'p1',
            status: AppointmentStatus.COMPLETED,
            attendanceStatus: 'PRESENT',
            attendanceRowStatus: 'PRESENT',
            priceSnapshot: 150_000,
            hasBillingState: false,
          },
          {
            id: 'appt-completed-no-att',
            parentId: 'p1',
            status: AppointmentStatus.COMPLETED,
            attendanceStatus: null,
            attendanceRowStatus: null,
            assignmentPriceSnapshot: 120_000,
            hasBillingState: false,
          },
          {
            id: 'appt-legacy-zero-price',
            parentId: 'p1',
            status: AppointmentStatus.COMPLETED,
            attendanceStatus: 'PRESENT',
            priceSnapshot: 0,
            hasBillingState: false,
          },
          {
            id: 'appt-scheduled-no-charge',
            parentId: 'p1',
            status: AppointmentStatus.SCHEDULED,
            attendanceStatus: null,
            priceSnapshot: 120_000,
            hasBillingState: false,
          },
        ],
        [],
      );

      expect(plan.creates).toEqual([]);
      expect(plan.blocked).toEqual([]);
      expect(plan.skippedNoCharges).toBe(1);
      expect(plan.reviewRequired).toEqual([
        expect.objectContaining({
          appointmentId: 'appt-present-no-charge',
          classification: 'PRESENT_NO_BILLING_STATE_NO_CHARGE',
          effectivePriceSnapshot: 150_000,
        }),
        expect.objectContaining({
          appointmentId: 'appt-completed-no-att',
          classification: 'COMPLETED_WITHOUT_ATTENDANCE_NO_CHARGE',
          effectivePriceSnapshot: 120_000,
        }),
        expect.objectContaining({
          appointmentId: 'appt-legacy-zero-price',
          classification: 'LEGACY_ZERO_PRICE_UNVERIFIED',
          effectivePriceSnapshot: 0,
        }),
      ]);
    });
  });

  describe('assertP3bIntegrationDatabaseUrl fail-closed guard', () => {
    it('accepts only exact p3b_tester@127.0.0.1:5432/massaj_p3b_test inline target', () => {
      expect(
        assertP3bIntegrationDatabaseUrl('postgresql://p3b_tester:pw@127.0.0.1:5432/massaj_p3b_test'),
      ).toEqual({
        databaseUrl: 'postgresql://p3b_tester:pw@127.0.0.1:5432/massaj_p3b_test',
        host: '127.0.0.1',
        port: 5432,
        databaseName: 'massaj_p3b_test',
        username: 'p3b_tester',
      });

      expect(() => assertP3bIntegrationDatabaseUrl(undefined)).toThrow('inline DATABASE_URL is required');
      expect(() =>
        assertP3bIntegrationDatabaseUrl('postgresql://postgres:pw@127.0.0.1:5432/massaj_p3b_test'),
      ).toThrow('integration target mismatch');
      expect(() =>
        assertP3bIntegrationDatabaseUrl('postgresql://p3b_tester:pw@localhost:5432/child_rehab_crm'),
      ).toThrow('integration target mismatch');
      expect(() =>
        assertP3bIntegrationDatabaseUrl('postgresql://p3b_tester:pw@127.0.0.1:5432/massaj_p3b_shadow'),
      ).toThrow('integration target mismatch');
    });
  });
});
