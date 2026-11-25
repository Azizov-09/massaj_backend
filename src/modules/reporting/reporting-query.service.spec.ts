import { BadRequestException } from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ReportingQueryService } from './reporting-query.service';

describe('ReportingQueryService (AUD-20 Pure SQL Aggregations & Timezone Bounds)', () => {
  let service: ReportingQueryService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
      centerSettings: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Tashkent' }) },
      child: { count: jest.fn().mockResolvedValue(4), groupBy: jest.fn().mockResolvedValue([]) },
      specialist: { count: jest.fn().mockResolvedValue(1), groupBy: jest.fn().mockResolvedValue([]) },
      attendance: { groupBy: jest.fn().mockResolvedValue([]) },
      transaction: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      payment: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }) },
    };
    service = new ReportingQueryService(prisma as PrismaService);
  });

  describe('computePeriodBounds (Asia/Tashkent)', () => {
    it('computes last7Days as exact 7 local calendar days including today (midnight-to-midnight UTC bounds)', () => {
      // 2026-11-25 12:00 Tashkent = 2026-11-25T07:00:00.000Z
      const ref = new Date('2026-11-25T07:00:00.000Z');
      const bounds = service.computePeriodBounds('last7Days', 'Asia/Tashkent', ref);

      // Exact 7 local days: 2026-11-19, 20, 21, 22, 23, 24, 25 -> [2026-11-19 00:00 +05, 2026-11-26 00:00 +05)
      expect(bounds.localToday).toBe('2026-11-25');
      expect(bounds.from.toISOString()).toBe('2026-11-18T19:00:00.000Z');
      expect(bounds.toExclusive.toISOString()).toBe('2026-11-25T19:00:00.000Z');
      const diffDays = (bounds.toExclusive.getTime() - bounds.from.getTime()) / 86_400_000;
      expect(diffDays).toBe(7);
    });

    it('computes thisWeek starting Monday across both midweek and Sunday', () => {
      // Wednesday 2026-11-25 10:00 Tashkent -> Monday is 2026-11-23 00:00 +05 = 2026-11-22T19:00:00.000Z
      const wed = service.computePeriodBounds('thisWeek', 'Asia/Tashkent', new Date('2026-11-25T05:00:00.000Z'));
      expect(wed.from.toISOString()).toBe('2026-11-22T19:00:00.000Z');
      expect(wed.toExclusive.toISOString()).toBe('2026-11-25T19:00:00.000Z');

      // Sunday 2026-11-29 23:00 Tashkent -> STILL same week Monday 2026-11-23!
      const sun = service.computePeriodBounds('thisWeek', 'Asia/Tashkent', new Date('2026-11-29T18:00:00.000Z'));
      expect(sun.from.toISOString()).toBe('2026-11-22T19:00:00.000Z');
      expect(sun.toExclusive.toISOString()).toBe('2026-11-29T19:00:00.000Z');
    });

    it('computes thisMonth and lastMonth accurately across year boundary', () => {
      const jan = service.computePeriodBounds('lastMonth', 'Asia/Tashkent', new Date('2026-01-15T10:00:00.000Z'));
      expect(jan.from.toISOString()).toBe('2025-11-30T19:00:00.000Z'); // 2025-12-01 00:00 +05
      expect(jan.toExclusive.toISOString()).toBe('2025-12-31T19:00:00.000Z'); // 2026-01-01 00:00 +05
    });
  });

  describe('SQL bigint wallet aggregate and dashboard semantics', () => {
    it('parses >32-bit bigint familyDebt & familyDepositCredit cleanly', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        { familyDebt: '5000000000', familyDepositCredit: '3000000000', debtorCount: 7 },
      ]);

      const agg = await service.getFamilyWalletAggregate();
      expect(agg).toEqual({
        familyDebt: 5_000_000_000,
        familyDepositCredit: 3_000_000_000,
        debtorCount: 7,
      });
    });

    it('separates cashReceipts from netPerformedServiceFees and omits fake monthlyDebt / overdueDays', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([{ total: 5, present: 3, absent: 1, pending: 1 }]) // todayAppt
        .mockResolvedValueOnce([{ familyDebt: '250000', familyDepositCredit: '100000', debtorCount: 2 }]) // wallet
        .mockResolvedValueOnce([{ cashReceipts: '400000' }]) // today payments
        .mockResolvedValueOnce([{ refunds: '50000', grossCharges: '300000', chargeReversals: '100000', expensesTotal: '90000' }]) // today ledger
        .mockResolvedValueOnce([{ cashReceipts: '1200000' }]) // month payments
        .mockResolvedValueOnce([{ refunds: '50000', grossCharges: '900000', chargeReversals: '150000', expensesTotal: '90000' }]) // month ledger
        .mockResolvedValueOnce([{ cashReceipts: '2500000' }]) // all-time payments
        .mockResolvedValueOnce([{ refunds: '100000', grossCharges: '2000000', chargeReversals: '300000', expensesTotal: '500000' }]); // all-time ledger

      const dashboard = await service.getDashboardMetrics();

      expect(dashboard.todayReceipts).toBe(400_000);
      expect(dashboard.todayPerformedServiceFees).toBe(200_000); // 300k - 100k reversal
      expect(dashboard.netPerformedServiceFees).toBe(1_700_000); // 2,000k - 300k
      expect(dashboard.familyDebt).toBe(250_000);
      expect(dashboard.debtorCount).toBe(2);
      expect(dashboard.familyDepositCredit).toBe(100_000);
      expect(dashboard.todayAppointments).toBe(5);
      expect(dashboard.todayPresent).toBe(3);
      expect(dashboard.todayAbsent).toBe(1);
      expect(dashboard.todayPending).toBe(1);
      expect('monthlyDebt' in dashboard).toBe(false);
      expect('newDebtInPeriod' in dashboard).toBe(false);
      expect('overdueDays' in dashboard).toBe(false);
    });
  });

  describe('Financial Report shared predicate & validation', () => {
    it('rejects invalid transaction type filter and invalid date ranges', async () => {
      await expect(service.getFinancialReport({ status: 'INVALID_TYPE' })).rejects.toThrow(BadRequestException);
      await expect(
        service.getFinancialReport({ from: '2026-11-20', to: '2026-11-10' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('applies type=REFUND consistently to items, total, and summary without overriding type filter', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          total: 2,
          totalIn: '0',
          totalOut: '80000',
          paymentsTotal: '0',
          refundsTotal: '80000',
          grossSessionChargesTotal: '0',
          chargeReversalsTotal: '0',
          adjustmentsNet: '0',
          expensesTotal: '0',
        },
      ]);
      prisma.transaction.findMany.mockResolvedValueOnce([]);
      prisma.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: 0 } });

      const report = await service.getFinancialReport({ type: TransactionType.REFUND, page: 1, limit: 150 });
      expect(prisma.transaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [{ type: TransactionType.REFUND }] },
          take: 100,
        }),
      );
      expect(report.meta).toEqual({ page: 1, limit: 100, total: 2, totalPages: 1 });
      expect(report.summary.refundsTotal).toBe(80_000);
      expect(report.summary.totalOut).toBe(80_000);
    });
  });
});
