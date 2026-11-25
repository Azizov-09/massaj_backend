import { randomUUID } from 'crypto';
import {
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
} from '@prisma/client';
import {
  toSafeMoneyNumber,
  walletNetToFinancialState,
} from '../src/common/utils/money.util';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';

interface CapturedPrismaError {
  code?: string;
  meta?: Record<string, unknown>;
  message: string;
}

function asPrismaError(err: unknown): CapturedPrismaError {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; meta?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'string' ? rec.code : undefined,
      meta: rec.meta && typeof rec.meta === 'object' ? (rec.meta as Record<string, unknown>) : undefined,
      message: typeof rec.message === 'string' ? rec.message : JSON.stringify(err),
    };
  }
  return { message: String(err) };
}

describe('P3b PostgreSQL Constraints, Partial Uniques & BigInt Integration Tests', () => {
  let prisma: PrismaClient;

  // Dedicated synthetic hierarchy isolated to this suite
  const ids = {
    specialistUser: randomUUID(),
    parentUser: randomUUID(),
    specialist: randomUUID(),
    parent: randomUUID(),
    child1: randomUUID(),
    child2: randomUUID(),
    service: randomUUID(),
  };

  beforeAll(async () => {
    const verified = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    prisma = new PrismaClient({ datasourceUrl: verified.databaseUrl });
    await prisma.$connect();

    await prisma.user.createMany({
      data: [
        {
          id: ids.specialistUser,
          fullName: 'Integration Specialist',
          phone: `+99891${String(Math.floor(1_000_000 + Math.random() * 8_999_999))}`,
          passwordHash: 'int-hash',
          role: Role.SPECIALIST,
        },
        {
          id: ids.parentUser,
          fullName: 'Integration Parent',
          phone: `+99893${String(Math.floor(1_000_000 + Math.random() * 8_999_999))}`,
          passwordHash: 'int-hash',
          role: Role.PARENT,
        },
      ],
    });

    await prisma.specialist.create({
      data: {
        id: ids.specialist,
        userId: ids.specialistUser,
        specialization: 'Integration Test Therapy',
        experienceYears: 3,
        status: SpecialistStatus.ACTIVE,
      },
    });

    await prisma.parent.create({
      data: {
        id: ids.parent,
        userId: ids.parentUser,
      },
    });

    await prisma.child.createMany({
      data: [
        {
          id: ids.child1,
          firstName: 'IntChildOne',
          lastName: 'P3b',
          birthDate: new Date('2020-01-10T00:00:00Z'),
          gender: Gender.MALE,
        },
        {
          id: ids.child2,
          firstName: 'IntChildTwo',
          lastName: 'P3b',
          birthDate: new Date('2021-05-12T00:00:00Z'),
          gender: Gender.FEMALE,
        },
      ],
    });

    await prisma.childParent.createMany({
      data: [
        { childId: ids.child1, parentId: ids.parent, relationship: 'Mother', isPrimary: true },
        { childId: ids.child2, parentId: ids.parent, relationship: 'Mother', isPrimary: true },
      ],
    });

    await prisma.service.create({
      data: {
        id: ids.service,
        name: 'Int Therapy 45m',
        durationMinutes: 45,
        price: 150_000,
        status: ServiceStatus.ACTIVE,
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.$transaction([
      prisma.appointmentBillingState.deleteMany({
        where: { appointment: { parentId: ids.parent } },
      }),
      prisma.transaction.deleteMany({ where: { parentId: ids.parent } }),
      prisma.payment.deleteMany({ where: { parentId: ids.parent } }),
      prisma.attendance.deleteMany({ where: { childId: { in: [ids.child1, ids.child2] } } }),
      prisma.assessment.deleteMany({ where: { childId: { in: [ids.child1, ids.child2] } } }),
      prisma.appointment.deleteMany({ where: { parentId: ids.parent } }),
      prisma.serviceAssignment.deleteMany({ where: { parentId: ids.parent } }),
      prisma.parentWallet.deleteMany({ where: { parentId: ids.parent } }),
      prisma.childParent.deleteMany({ where: { parentId: ids.parent } }),
      prisma.child.deleteMany({ where: { id: { in: [ids.child1, ids.child2] } } }),
      prisma.service.deleteMany({ where: { id: ids.service } }),
      prisma.specialist.deleteMany({ where: { id: ids.specialist } }),
      prisma.parent.deleteMany({ where: { id: ids.parent } }),
      prisma.user.deleteMany({ where: { id: { in: [ids.specialistUser, ids.parentUser] } } }),
    ]);
    await prisma.$disconnect();
  });

  describe('D1. Allowed operations', () => {
    it('allows family-level Payment with childId=NULL and PAYMENT ledger with childId=NULL', async () => {
      const payment = await prisma.payment.create({
        data: {
          parentId: ids.parent,
          childId: null,
          amount: 250_000,
          method: PaymentMethod.CASH,
          paidAt: new Date('2026-11-01T10:00:00Z'),
        },
      });
      const tx = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: null,
          paymentId: payment.id,
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: 250_000,
          description: 'Family deposit without childId',
        },
      });
      expect(payment.childId).toBeNull();
      expect(tx.childId).toBeNull();
    });

    it('allows two unscheduled (startAt=NULL, endAt=NULL) appointments on the same scheduledDate', async () => {
      const day = new Date('2026-11-28T00:00:00Z');
      const a1 = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: day,
          startAt: null,
          endAt: null,
        },
      });
      const a2 = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          scheduledDate: day,
          startAt: null,
          endAt: null,
        },
      });
      expect(a1.startAt).toBeNull();
      expect(a2.startAt).toBeNull();
    });

    it('allows SESSION_CHARGE reversal referencing original charge via reversesId on the same appointment', async () => {
      const appt = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt: new Date('2026-11-29T09:00:00Z'),
          endAt: new Date('2026-11-29T09:45:00Z'),
          status: AppointmentStatus.COMPLETED,
        },
      });
      const charge = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 150_000,
          description: 'Initial charge',
        },
      });
      const reversal = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          reversesId: charge.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.IN,
          amount: 150_000,
          description: 'Full charge reversal',
        },
      });
      expect(reversal.reversesId).toBe(charge.id);
    });

    it('allows booking a new active appointment at the same specialistId+startAt as a CANCELLED appointment', async () => {
      const startAt = new Date('2026-11-30T10:00:00Z');
      const endAt = new Date('2026-11-30T10:45:00Z');
      await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt,
          endAt,
          status: AppointmentStatus.CANCELLED,
        },
      });
      const replacement = await prisma.appointment.create({
        data: {
          childId: ids.child2,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt,
          endAt,
          status: AppointmentStatus.SCHEDULED,
        },
      });
      expect(replacement.status).toBe(AppointmentStatus.SCHEDULED);
    });
  });

  describe('D2. Rejected operations & Prisma error mapping', () => {
    it('enforces AppointmentBillingState uniqueness & CHECK while allowing Charge1 -> Reversal1 -> Charge2 history in Transaction', async () => {
      const appt = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt: new Date('2026-12-01T10:00:00Z'),
          endAt: new Date('2026-12-01T10:45:00Z'),
          status: AppointmentStatus.COMPLETED,
        },
      });
      const charge1 = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 150_000,
          description: 'First charge',
        },
      });
      const billingState = await prisma.appointmentBillingState.create({
        data: {
          appointmentId: appt.id,
          status: 'CHARGED',
          activeChargeTransactionId: charge1.id,
          lastTransactionId: charge1.id,
          chargedAmount: 150_000,
        },
      });

      // Second billing state row for same appointment must fail with P2002
      let caughtDuplicateAppt: CapturedPrismaError | null = null;
      try {
        await prisma.appointmentBillingState.create({
          data: {
            appointmentId: appt.id,
            status: 'UNBILLED',
          },
        });
      } catch (err) {
        caughtDuplicateAppt = asPrismaError(err);
      }
      expect(caughtDuplicateAppt?.code).toBe('P2002');
      process.stdout.write(
        `[P2002_META AppointmentBillingState_appointmentId_key] ${JSON.stringify(caughtDuplicateAppt?.meta ?? null)}\n`,
      );

      // Reusing same activeChargeTransactionId on another appointment must fail with P2002
      const appt2 = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt: new Date('2026-12-01T12:00:00Z'),
          endAt: new Date('2026-12-01T12:45:00Z'),
          status: AppointmentStatus.COMPLETED,
        },
      });
      let caughtDuplicateChargeRef: CapturedPrismaError | null = null;
      try {
        await prisma.appointmentBillingState.create({
          data: {
            appointmentId: appt2.id,
            status: 'CHARGED',
            activeChargeTransactionId: charge1.id,
            lastTransactionId: charge1.id,
            chargedAmount: 150_000,
          },
        });
      } catch (err) {
        caughtDuplicateChargeRef = asPrismaError(err);
      }
      expect(caughtDuplicateChargeRef?.code).toBe('P2002');

      // CHECK constraint: CHARGED without activeChargeTransactionId must fail at DB layer
      await expect(
        prisma.appointmentBillingState.create({
          data: {
            appointmentId: appt2.id,
            status: 'CHARGED',
            activeChargeTransactionId: null,
          },
        }),
      ).rejects.toThrow(/AppointmentBillingState_state_consistency_check/);

      // P5 cutover: Charge1 -> Reversal1 -> Charge2 history in Transaction succeeds while BillingState tracks active charge
      const reversal1 = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.IN,
          amount: 150_000,
          reversesId: charge1.id,
          description: 'Reversal 1',
        },
      });
      await prisma.appointmentBillingState.update({
        where: { id: billingState.id },
        data: {
          status: 'REVERSED',
          activeChargeTransactionId: null,
          lastTransactionId: reversal1.id,
          chargedAmount: null,
        },
      });
      const charge2 = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 150_000,
          description: 'Re-charge after ABSENT->PRESENT',
        },
      });
      const finalState = await prisma.appointmentBillingState.update({
        where: { id: billingState.id },
        data: {
          status: 'CHARGED',
          activeChargeTransactionId: charge2.id,
          lastTransactionId: charge2.id,
          chargedAmount: 150_000,
        },
      });
      expect(finalState.activeChargeTransactionId).toBe(charge2.id);
    });

    it('rejects second reversal referencing the same original transaction', async () => {
      const appt = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt: new Date('2026-12-02T10:00:00Z'),
          endAt: new Date('2026-12-02T10:45:00Z'),
          status: AppointmentStatus.COMPLETED,
        },
      });
      const orig = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 150_000,
          description: 'Orig for double reversal check',
        },
      });
      await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          childId: ids.child1,
          appointmentId: appt.id,
          reversesId: orig.id,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.IN,
          amount: 150_000,
          description: 'First reversal',
        },
      });

      let caught: CapturedPrismaError | null = null;
      try {
        await prisma.transaction.create({
          data: {
            parentId: ids.parent,
            childId: ids.child1,
            appointmentId: appt.id,
            reversesId: orig.id,
            type: TransactionType.SESSION_CHARGE,
            direction: TransactionDirection.IN,
            amount: 150_000,
            description: 'Second reversal',
          },
        });
      } catch (err) {
        caught = asPrismaError(err);
      }
      expect(caught?.code).toBe('P2002');
      process.stdout.write(
        `[P2002_META Transaction_reversesId_key] ${JSON.stringify(caught?.meta ?? null)}\n`,
      );
    });

    it('rejects reversesId on non-SESSION_CHARGE transaction via Transaction_reverses_type_check', async () => {
      const charge = await prisma.transaction.create({
        data: {
          parentId: ids.parent,
          type: TransactionType.SESSION_CHARGE,
          direction: TransactionDirection.OUT,
          amount: 50_000,
          description: 'Base charge',
        },
      });

      await expect(
        prisma.transaction.create({
          data: {
            parentId: ids.parent,
            reversesId: charge.id,
            type: TransactionType.REFUND,
            direction: TransactionDirection.IN,
            amount: 50_000,
            description: 'Invalid REFUND using reversesId',
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects invalid Appointment time bounds (startAt set + endAt null, end <= start) and negative version', async () => {
      await expect(
        prisma.appointment.create({
          data: {
            childId: ids.child1,
            parentId: ids.parent,
            specialistId: ids.specialist,
            serviceId: ids.service,
            startAt: new Date('2026-12-03T10:00:00Z'),
            endAt: null,
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.appointment.create({
          data: {
            childId: ids.child1,
            parentId: ids.parent,
            specialistId: ids.specialist,
            serviceId: ids.service,
            startAt: new Date('2026-12-03T11:00:00Z'),
            endAt: new Date('2026-12-03T10:00:00Z'),
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.appointment.create({
          data: {
            childId: ids.child1,
            parentId: ids.parent,
            specialistId: ids.specialist,
            serviceId: ids.service,
            startAt: new Date('2026-12-03T10:00:00Z'),
            endAt: new Date('2026-12-03T10:00:00Z'),
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.appointment.create({
          data: {
            childId: ids.child1,
            parentId: ids.parent,
            specialistId: ids.specialist,
            serviceId: ids.service,
            version: -1,
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects duplicate active specialistId+startAt booking via Appointment_specialistId_startAt_active_key (P2002)', async () => {
      const startAt = new Date('2026-12-04T11:00:00Z');
      const endAt = new Date('2026-12-04T11:45:00Z');
      await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt,
          endAt,
          status: AppointmentStatus.SCHEDULED,
        },
      });

      let caught: CapturedPrismaError | null = null;
      try {
        await prisma.appointment.create({
          data: {
            childId: ids.child2,
            parentId: ids.parent,
            specialistId: ids.specialist,
            serviceId: ids.service,
            startAt,
            endAt,
            status: AppointmentStatus.CONFIRMED,
          },
        });
      } catch (err) {
        caught = asPrismaError(err);
      }
      expect(caught?.code).toBe('P2002');
      process.stdout.write(
        `[P2002_META Appointment_specialistId_startAt_active_key] ${JSON.stringify(caught?.meta ?? null)}\n`,
      );
    });

    it('rejects negative version on ParentWallet and 0/oversized Payment & Transaction amounts', async () => {
      await expect(
        prisma.parentWallet.create({
          data: { parentId: ids.parent, version: -1 },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.payment.create({
          data: {
            parentId: ids.parent,
            amount: 0,
            method: PaymentMethod.CASH,
            paidAt: new Date('2026-11-01T10:00:00Z'),
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.transaction.create({
          data: {
            parentId: ids.parent,
            type: TransactionType.ADJUSTMENT,
            direction: TransactionDirection.IN,
            amount: 2_000_000_001,
            description: 'Over INT cap',
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects invalid monetary amounts (0 or > 2,000,000,000)', async () => {
      await expect(
        prisma.transaction.create({
          data: {
            parentId: ids.parent,
            type: TransactionType.ADJUSTMENT,
            direction: TransactionDirection.IN,
            amount: 0,
            description: 'Zero amount',
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.payment.create({
          data: {
            parentId: ids.parent,
            amount: 2_000_000_001,
            method: PaymentMethod.CASH,
            paidAt: new Date('2026-11-01T10:00:00Z'),
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects invalid ServiceAssignment bounds (totalSessions<=0, completed>total, completed<0, workingDays 7/-1, bad startTime, version<0)', async () => {
      const base = {
        childId: ids.child1,
        parentId: ids.parent,
        serviceId: ids.service,
        serviceNameSnapshot: 'Int Therapy',
        priceSnapshot: 150_000,
        durationMinutesSnapshot: 45,
        totalSessions: 5,
        completedSessions: 0,
        startDate: new Date('2026-12-01T00:00:00Z'),
        workingDays: [1, 3, 5],
      };

      await expect(prisma.serviceAssignment.create({ data: { ...base, totalSessions: 0 } })).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, completedSessions: 6 } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, completedSessions: -1 } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, workingDays: [7] } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, workingDays: [-1] } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, startTime: '9:00' } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, startTime: '24:00' } }),
      ).rejects.toThrow();
      await expect(
        prisma.serviceAssignment.create({ data: { ...base, startTime: '09:60' } }),
      ).rejects.toThrow();
      await expect(prisma.serviceAssignment.create({ data: { ...base, version: -1 } })).rejects.toThrow();
    });

    it('rejects Assessment scores outside 1..5 (0 or 6)', async () => {
      await expect(
        prisma.assessment.create({
          data: {
            childId: ids.child1,
            specialistId: ids.specialist,
            movementScore: 0,
            professionalObservation: 'Invalid 0',
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.assessment.create({
          data: {
            childId: ids.child1,
            specialistId: ids.specialist,
            sessionResponseScore: 6,
            professionalObservation: 'Invalid 6',
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects duplicate Attendance.appointmentId and duplicate IdempotencyOperation key', async () => {
      const appt = await prisma.appointment.create({
        data: {
          childId: ids.child1,
          parentId: ids.parent,
          specialistId: ids.specialist,
          serviceId: ids.service,
          startAt: new Date('2026-12-05T10:00:00Z'),
          endAt: new Date('2026-12-05T10:45:00Z'),
          status: AppointmentStatus.COMPLETED,
        },
      });
      await prisma.attendance.create({
        data: {
          childId: ids.child1,
          specialistId: ids.specialist,
          appointmentId: appt.id,
          status: AttendanceStatus.PRESENT,
        },
      });
      await expect(
        prisma.attendance.create({
          data: {
            childId: ids.child1,
            specialistId: ids.specialist,
            appointmentId: appt.id,
            status: AttendanceStatus.ABSENT,
          },
        }),
      ).rejects.toThrow();

      const scope = `test:${ids.parent}`;
      await prisma.idempotencyOperation.create({
        data: {
          scope,
          operationType: 'TOP_UP',
          clientKey: 'dup-key-1',
          requestHash: 'hash-1',
        },
      });
      try {
        await prisma.idempotencyOperation.create({
          data: {
            scope,
            operationType: 'TOP_UP',
            clientKey: 'dup-key-1',
            requestHash: 'hash-1',
          },
        });
        throw new Error('Expected duplicate IdempotencyOperation to fail');
      } catch (err) {
        expect(asPrismaError(err).code).toBe('P2002');
      } finally {
        await prisma.idempotencyOperation.deleteMany({ where: { scope } });
      }
    });
  });

  describe('E. Large monetary sums: BigInt ParentWallet vs Prisma Int _sum', () => {
    it('writes/reads ParentWallet.netUZS = 5_000_000_000n and converts safely via money.util', async () => {
      const wallet = await prisma.parentWallet.upsert({
        where: { parentId: ids.parent },
        create: { parentId: ids.parent, netUZS: 5_000_000_000n },
        update: { netUZS: 5_000_000_000n },
      });
      expect(wallet.netUZS).toBe(5_000_000_000n);
      expect(typeof wallet.netUZS).toBe('bigint');
      expect(toSafeMoneyNumber(wallet.netUZS, 'netUZS')).toBe(5_000_000_000);
      expect(walletNetToFinancialState(wallet.netUZS)).toEqual({
        net: 5_000_000_000,
        balance: 5_000_000_000,
        debt: 0,
      });
    });

    it('verifies Prisma _sum vs ::bigint raw SQL when Int sum exceeds 2,147,483,647', async () => {
      await prisma.transaction.createMany({
        data: [
          {
            parentId: ids.parent,
            type: TransactionType.ADJUSTMENT,
            direction: TransactionDirection.IN,
            amount: 1_500_000_000,
            description: 'Large sum check A',
          },
          {
            parentId: ids.parent,
            type: TransactionType.ADJUSTMENT,
            direction: TransactionDirection.IN,
            amount: 1_500_000_000,
            description: 'Large sum check B',
          },
        ],
      });

      const rawRows = await prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        SELECT COALESCE(SUM("amount"), 0)::bigint AS total
        FROM "Transaction"
        WHERE "parentId" = ${ids.parent}::uuid
          AND "type" = 'ADJUSTMENT'
          AND "direction" = 'IN'
      `);
      expect(rawRows[0]?.total).toBe(3_000_000_000n);

      const agg = await prisma.transaction.aggregate({
        where: {
          parentId: ids.parent,
          type: TransactionType.ADJUSTMENT,
          direction: TransactionDirection.IN,
        },
        _sum: { amount: true },
      });
      expect(typeof agg._sum.amount).toBe('number');
      expect(agg._sum.amount).toBe(3_000_000_000);
      process.stdout.write(
        `[E2_PRISMA_SUM_GT_INT32] type=${typeof agg._sum.amount}, value=${String(agg._sum.amount)}\n`,
      );
    });
  });
});
