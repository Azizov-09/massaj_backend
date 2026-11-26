import { BadRequestException, Injectable } from '@nestjs/common';
import {
  AttendanceStatus,
  ChildStatus,
  NotificationDeliveryStatus,
  Prisma,
  SpecialistStatus,
  TransactionType,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import {
  addCalendarDays,
  assertMaxDateRangeSpan,
  assertValidTimeZone,
  DEFAULT_CENTER_TIMEZONE,
  localDateAndTimeToUtc,
  parseCalendarDate,
  parseQueryRangeBound,
  utcToLocalParts,
} from '../../common/time/center-time.util';
import { toSafeMoneyNumber } from '../../common/utils/money.util';
import { PrismaService } from '../../database/prisma.service';
import { presentProgressDto, PROGRESS_INCLUDE } from '../clinical/presenters/clinical.presenter';
import {
  PAYMENT_SELECT,
  presentPaymentDto,
  presentTransactionDto,
  TRANSACTION_SELECT,
} from '../finance/presenters/finance.presenter';

export type AnalyticsPeriod =
  | 'today'
  | 'yesterday'
  | 'last7Days'
  | 'thisWeek'
  | 'thisMonth'
  | 'lastMonth'
  | 'thisYear';

export interface FinancialReportFilter {
  from?: string;
  to?: string;
  parentId?: string;
  childId?: string;
  type?: TransactionType;
  status?: string;
  page?: number;
  limit?: number;
}

export interface GenericReportFilter {
  from?: string;
  to?: string;
  specialistId?: string;
  parentId?: string;
  childId?: string;
  status?: string;
  page?: number;
  limit?: number;
}

const VALID_TRANSACTION_TYPES = new Set<string>(Object.values(TransactionType));
const VALID_ATTENDANCE_STATUSES = new Set<string>(Object.values(AttendanceStatus));
const VALID_CHILD_STATUSES = new Set<string>(Object.values(ChildStatus));
const VALID_SPECIALIST_STATUSES = new Set<string>(Object.values(SpecialistStatus));

@Injectable()
export class ReportingQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveCenterTimeZone(): Promise<string> {
    const settings = await this.prisma.centerSettings.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { timezone: true },
    });
    return assertValidTimeZone(settings?.timezone ?? DEFAULT_CENTER_TIMEZONE);
  }

  /**
   * Computes half-open UTC [from, toExclusive) period bounds anchored in center timezone.
   * - last7Days: exactly 7 local calendar days including today ([today - 6d, tomorrow))
   * - thisWeek: Monday-first week ([monday, tomorrow))
   */
  computePeriodBounds(
    period: AnalyticsPeriod,
    timeZone: string = DEFAULT_CENTER_TIMEZONE,
    referenceInstant: Date = new Date(),
  ): { from: Date; toExclusive: Date; timeZone: string; localToday: string } {
    const tz = assertValidTimeZone(timeZone);
    const localNow = utcToLocalParts(referenceInstant, tz);
    const localToday = localNow.date;
    const todayStart = localDateAndTimeToUtc(localToday, '00:00', tz);
    const tomorrowIso = addCalendarDays(localToday, 1);
    const tomorrowStart = localDateAndTimeToUtc(tomorrowIso, '00:00', tz);

    switch (period) {
      case 'today':
        return { from: todayStart, toExclusive: tomorrowStart, timeZone: tz, localToday };
      case 'yesterday': {
        const yesterdayIso = addCalendarDays(localToday, -1);
        return {
          from: localDateAndTimeToUtc(yesterdayIso, '00:00', tz),
          toExclusive: todayStart,
          timeZone: tz,
          localToday,
        };
      }
      case 'last7Days': {
        // Bug AUD-20 fix: today + preceding 6 local calendar days = exact 7 days
        const sixDaysAgoIso = addCalendarDays(localToday, -6);
        return {
          from: localDateAndTimeToUtc(sixDaysAgoIso, '00:00', tz),
          toExclusive: tomorrowStart,
          timeZone: tz,
          localToday,
        };
      }
      case 'thisWeek': {
        // Bug AUD-20 fix: ISO Monday-first week (Mon=0..Sun=6)
        const daysSinceMonday = (localNow.jsWeekday + 6) % 7;
        const mondayIso = addCalendarDays(localToday, -daysSinceMonday);
        return {
          from: localDateAndTimeToUtc(mondayIso, '00:00', tz),
          toExclusive: tomorrowStart,
          timeZone: tz,
          localToday,
        };
      }
      case 'thisMonth': {
        const parsed = parseCalendarDate(localToday);
        const monthStartIso = `${String(parsed.year).padStart(4, '0')}-${String(parsed.month).padStart(2, '0')}-01`;
        const nextMonthYear = parsed.month === 12 ? parsed.year + 1 : parsed.year;
        const nextMonthNum = parsed.month === 12 ? 1 : parsed.month + 1;
        const nextMonthIso = `${String(nextMonthYear).padStart(4, '0')}-${String(nextMonthNum).padStart(2, '0')}-01`;
        return {
          from: localDateAndTimeToUtc(monthStartIso, '00:00', tz),
          toExclusive: localDateAndTimeToUtc(nextMonthIso, '00:00', tz),
          timeZone: tz,
          localToday,
        };
      }
      case 'lastMonth': {
        const parsed = parseCalendarDate(localToday);
        const monthStartIso = `${String(parsed.year).padStart(4, '0')}-${String(parsed.month).padStart(2, '0')}-01`;
        const prevMonthYear = parsed.month === 1 ? parsed.year - 1 : parsed.year;
        const prevMonthNum = parsed.month === 1 ? 12 : parsed.month - 1;
        const prevMonthIso = `${String(prevMonthYear).padStart(4, '0')}-${String(prevMonthNum).padStart(2, '0')}-01`;
        return {
          from: localDateAndTimeToUtc(prevMonthIso, '00:00', tz),
          toExclusive: localDateAndTimeToUtc(monthStartIso, '00:00', tz),
          timeZone: tz,
          localToday,
        };
      }
      case 'thisYear': {
        const parsed = parseCalendarDate(localToday);
        const yearStartIso = `${String(parsed.year).padStart(4, '0')}-01-01`;
        const nextYearIso = `${String(parsed.year + 1).padStart(4, '0')}-01-01`;
        return {
          from: localDateAndTimeToUtc(yearStartIso, '00:00', tz),
          toExclusive: localDateAndTimeToUtc(nextYearIso, '00:00', tz),
          timeZone: tz,
          localToday,
        };
      }
    }
  }

  private async resolveAnalyticsWindow(
    period: AnalyticsPeriod,
    from?: string,
    to?: string,
  ): Promise<{ from: Date; toExclusive: Date; timeZone: string }> {
    const timeZone = await this.resolveCenterTimeZone();
    if (!from && !to) {
      const bounds = this.computePeriodBounds(period, timeZone);
      return { from: bounds.from, toExclusive: bounds.toExclusive, timeZone };
    }
    const defaultBounds = this.computePeriodBounds(period, timeZone);
    const fromInstant = from
      ? parseQueryRangeBound(from, 'from', timeZone).utcInstant
      : defaultBounds.from;
    const toExclusiveInstant = to
      ? new Date(parseQueryRangeBound(to, 'to', timeZone).utcInstant.getTime() + 1)
      : defaultBounds.toExclusive;

    if (fromInstant >= toExclusiveInstant) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE_RANGE,
        message: "Boshlanish sanasi tugash sanasidan katta bo'lmasligi kerak",
      });
    }
    assertMaxDateRangeSpan(fromInstant, toExclusiveInstant);
    return { from: fromInstant, toExclusive: toExclusiveInstant, timeZone };
  }

  private resolveFilterDateRange(
    from: string | undefined,
    to: string | undefined,
    timeZone: string,
  ): { gte?: Date; lte?: Date } | undefined {
    if (!from && !to) return undefined;
    const fromBound = from ? parseQueryRangeBound(from, 'from', timeZone) : undefined;
    const toBound = to ? parseQueryRangeBound(to, 'to', timeZone) : undefined;
    if (fromBound && toBound && fromBound.utcInstant > toBound.utcInstant) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE_RANGE,
        message: "Boshlanish sanasi tugash sanasidan katta bo'lmasligi kerak",
      });
    }
    assertMaxDateRangeSpan(fromBound?.utcInstant, toBound?.utcInstant);
    return {
      ...(fromBound ? { gte: fromBound.utcInstant } : {}),
      ...(toBound ? { lte: toBound.utcInstant } : {}),
    };
  }

  /**
   * Computes family wallet aggregate across ParentWallet + any cold-ledger parents in SQL (bigint).
   * EXPENSE transactions are excluded cleanly.
   */
  async getFamilyWalletAggregate(): Promise<{
    familyDebt: number;
    familyDepositCredit: number;
    debtorCount: number;
  }> {
    const rows = await this.prisma.$queryRaw<
      Array<{ familyDebt: string; familyDepositCredit: string; debtorCount: number }>
    >(Prisma.sql`
      WITH cold_ledger AS (
        SELECT
          t."parentId",
          SUM(
            CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
          )::bigint AS net
        FROM "Transaction" t
        WHERE t."parentId" IS NOT NULL
          AND t."type" <> 'EXPENSE'
          AND NOT EXISTS (SELECT 1 FROM "ParentWallet" pw WHERE pw."parentId" = t."parentId")
        GROUP BY t."parentId"
      ),
      effective_wallets AS (
        SELECT pw."parentId", pw."netUZS" AS net FROM "ParentWallet" pw
        UNION ALL
        SELECT cl."parentId", cl.net FROM cold_ledger cl
      )
      SELECT
        COALESCE(SUM(CASE WHEN ew.net < 0 THEN -ew.net ELSE 0::bigint END), 0::bigint)::text AS "familyDebt",
        COALESCE(SUM(CASE WHEN ew.net > 0 THEN ew.net ELSE 0::bigint END), 0::bigint)::text AS "familyDepositCredit",
        COUNT(*) FILTER (WHERE ew.net < 0)::int AS "debtorCount"
      FROM effective_wallets ew
    `);

    const row = rows[0];
    return {
      familyDebt: toSafeMoneyNumber(BigInt(row?.familyDebt ?? '0'), 'familyDebt'),
      familyDepositCredit: toSafeMoneyNumber(
        BigInt(row?.familyDepositCredit ?? '0'),
        'familyDepositCredit',
      ),
      debtorCount: row?.debtorCount ?? 0,
    };
  }

  private pgUtcTimestamp(date: Date): Prisma.Sql {
    return Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`;
  }

  private async getCashAndServiceFeeMetrics(
    fromUtc: Date | null,
    toUtcExclusive: Date | null,
  ): Promise<{
    cashReceipts: number;
    refunds: number;
    netCashFlow: number;
    grossPerformedServiceFees: number;
    chargeReversals: number;
    netPerformedServiceFees: number;
    expensesTotal: number;
  }> {
    const fromPg = fromUtc ? this.pgUtcTimestamp(fromUtc) : null;
    const toPg = toUtcExclusive ? this.pgUtcTimestamp(toUtcExclusive) : null;
    const paymentWhere =
      fromPg && toPg
        ? Prisma.sql`WHERE p."paidAt" >= ${fromPg} AND p."paidAt" < ${toPg}`
        : Prisma.empty;
    const ledgerWhere =
      fromPg && toPg
        ? Prisma.sql`WHERE ((t."occurredAt" >= ${fromPg} AND t."occurredAt" < ${toPg}) OR (t."occurredAt" IS NULL AND t."createdAt" >= ${fromPg} AND t."createdAt" < ${toPg}))`
        : Prisma.empty;

    const [paymentRows, ledgerRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ cashReceipts: string }>>(Prisma.sql`
        SELECT COALESCE(SUM(p."amount"::bigint), 0::bigint)::text AS "cashReceipts"
        FROM "Payment" p
        ${paymentWhere}
      `),
      this.prisma.$queryRaw<
        Array<{
          refunds: string;
          grossCharges: string;
          chargeReversals: string;
          expensesTotal: string;
        }>
      >(Prisma.sql`
        SELECT
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'REFUND' AND t."direction" = 'OUT'), 0::bigint)::text AS "refunds",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'SESSION_CHARGE' AND t."direction" = 'OUT' AND t."reversesId" IS NULL), 0::bigint)::text AS "grossCharges",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'SESSION_CHARGE' AND t."direction" = 'IN' AND t."reversesId" IS NOT NULL), 0::bigint)::text AS "chargeReversals",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'EXPENSE'), 0::bigint)::text AS "expensesTotal"
        FROM "Transaction" t
        ${ledgerWhere}
      `),
    ]);

    const cashReceipts = toSafeMoneyNumber(BigInt(paymentRows[0]?.cashReceipts ?? '0'), 'cashReceipts');
    const refunds = toSafeMoneyNumber(BigInt(ledgerRows[0]?.refunds ?? '0'), 'refunds');
    const grossPerformedServiceFees = toSafeMoneyNumber(
      BigInt(ledgerRows[0]?.grossCharges ?? '0'),
      'grossPerformedServiceFees',
    );
    const chargeReversals = toSafeMoneyNumber(
      BigInt(ledgerRows[0]?.chargeReversals ?? '0'),
      'chargeReversals',
    );
    const expensesTotal = toSafeMoneyNumber(
      BigInt(ledgerRows[0]?.expensesTotal ?? '0'),
      'expensesTotal',
    );

    return {
      cashReceipts,
      refunds,
      netCashFlow: cashReceipts - refunds,
      grossPerformedServiceFees,
      chargeReversals,
      netPerformedServiceFees: grossPerformedServiceFees - chargeReversals,
      expensesTotal,
    };
  }

  async getDashboardMetrics() {
    const timeZone = await this.resolveCenterTimeZone();
    const todayBounds = this.computePeriodBounds('today', timeZone);
    const monthBounds = this.computePeriodBounds('thisMonth', timeZone);

    const todayStartPg = this.pgUtcTimestamp(todayBounds.from);
    const todayEndPg = this.pgUtcTimestamp(todayBounds.toExclusive);

    const [
      activeChildren,
      activeSpecialists,
      todayApptRows,
      allAttendanceByStatus,
      walletSummary,
      todayMetrics,
      monthMetrics,
      allTimeMetrics,
    ] = await Promise.all([
      this.prisma.child.count({ where: { status: ChildStatus.ACTIVE } }),
      this.prisma.specialist.count({ where: { status: SpecialistStatus.ACTIVE } }),
      this.prisma.$queryRaw<
        Array<{
          total: number;
          present: number;
          absent: number;
          pending: number;
        }>
      >(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE a."status" <> 'CANCELLED')::int AS total,
          COUNT(*) FILTER (
            WHERE a."status" <> 'CANCELLED'
              AND (a."attendanceStatus" IN ('PRESENT', 'LATE') OR (a."attendanceStatus" IS NULL AND a."status" = 'COMPLETED'))
          )::int AS present,
          COUNT(*) FILTER (
            WHERE a."status" <> 'CANCELLED'
              AND (a."attendanceStatus" IN ('ABSENT', 'NO_SHOW') OR (a."attendanceStatus" IS NULL AND a."status" = 'NO_SHOW'))
          )::int AS absent,
          COUNT(*) FILTER (
            WHERE a."status" IN ('SCHEDULED', 'CONFIRMED', 'IN_PROGRESS')
              AND a."attendanceStatus" IS NULL
          )::int AS pending
        FROM "Appointment" a
        WHERE a."scheduledDate" = ${todayBounds.localToday}::date
           OR (a."scheduledDate" IS NULL AND a."startAt" >= ${todayStartPg} AND a."startAt" < ${todayEndPg})
      `),
      this.prisma.attendance.groupBy({
        by: ['status'],
        _count: { id: true },
        orderBy: { status: 'asc' },
      }),
      this.getFamilyWalletAggregate(),
      this.getCashAndServiceFeeMetrics(todayBounds.from, todayBounds.toExclusive),
      this.getCashAndServiceFeeMetrics(monthBounds.from, monthBounds.toExclusive),
      this.getCashAndServiceFeeMetrics(null, null),
    ]);

    const todayAppt = todayApptRows[0] ?? { total: 0, present: 0, absent: 0, pending: 0 };
    const statusMap = new Map<AttendanceStatus, number>(
      allAttendanceByStatus.map((row) => [row.status, row._count.id]),
    );
    const totalAttendances = allAttendanceByStatus.reduce((acc, row) => acc + row._count.id, 0);
    const presentAll = statusMap.get(AttendanceStatus.PRESENT) ?? 0;
    const absentAll = statusMap.get(AttendanceStatus.ABSENT) ?? 0;
    const noShowAll = statusMap.get(AttendanceStatus.NO_SHOW) ?? 0;

    return {
      timeZone,
      localToday: todayBounds.localToday,
      activeChildren,
      activeSpecialists,
      todayAppointments: todayAppt.total,
      todayPresent: todayAppt.present,
      todayAbsent: todayAppt.absent,
      todayPending: todayAppt.pending,
      todayAttendanceSummary: {
        total: todayAppt.total,
        present: todayAppt.present,
        absent: todayAppt.absent,
        pending: todayAppt.pending,
      },
      todayReceipts: todayMetrics.cashReceipts,
      monthlyReceipts: monthMetrics.cashReceipts,
      totalReceipts: allTimeMetrics.cashReceipts,
      todayPerformedServiceFees: todayMetrics.netPerformedServiceFees,
      monthlyPerformedServiceFees: monthMetrics.netPerformedServiceFees,
      netPerformedServiceFees: allTimeMetrics.netPerformedServiceFees,
      grossPerformedServiceFees: allTimeMetrics.grossPerformedServiceFees,
      totalChargeReversals: allTimeMetrics.chargeReversals,
      totalRefunds: allTimeMetrics.refunds,
      familyDebt: walletSummary.familyDebt,
      debtorCount: walletSummary.debtorCount,
      familyDepositCredit: walletSummary.familyDepositCredit,
      attendanceRate: totalAttendances > 0 ? ((presentAll / totalAttendances) * 100).toFixed(1) : '0.0',
      absenceRate: totalAttendances > 0 ? ((absentAll / totalAttendances) * 100).toFixed(1) : '0.0',
      noShowRate: totalAttendances > 0 ? ((noShowAll / totalAttendances) * 100).toFixed(1) : '0.0',
    };
  }

  async getRevenueAnalytics(period: AnalyticsPeriod, from?: string, to?: string) {
    const window = await this.resolveAnalyticsWindow(period, from, to);
    const [metrics, walletSummary] = await Promise.all([
      this.getCashAndServiceFeeMetrics(window.from, window.toExclusive),
      this.getFamilyWalletAggregate(),
    ]);

    return {
      period,
      timeZone: window.timeZone,
      from: window.from,
      to: new Date(window.toExclusive.getTime() - 1),
      cashReceipts: metrics.cashReceipts,
      refunds: metrics.refunds,
      netCashFlow: metrics.netCashFlow,
      grossPerformedServiceFees: metrics.grossPerformedServiceFees,
      chargeReversals: metrics.chargeReversals,
      netPerformedServiceFees: metrics.netPerformedServiceFees,
      depositCreditBalance: walletSummary.familyDepositCredit,
      expensesExcluded: metrics.expensesTotal,
    };
  }

  async getDebtAnalytics(period: AnalyticsPeriod, from?: string, to?: string) {
    const window = await this.resolveAnalyticsWindow(period, from, to);
    const [walletSummary, periodMetrics, topDebtorRows] = await Promise.all([
      this.getFamilyWalletAggregate(),
      this.getCashAndServiceFeeMetrics(window.from, window.toExclusive),
      this.prisma.$queryRaw<
        Array<{
          parentId: string;
          debtUZS: string;
          fullName: string;
          phone: string;
        }>
      >(Prisma.sql`
        WITH cold_ledger AS (
          SELECT
            t."parentId",
            SUM(
              CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
            )::bigint AS net
          FROM "Transaction" t
          WHERE t."parentId" IS NOT NULL
            AND t."type" <> 'EXPENSE'
            AND NOT EXISTS (SELECT 1 FROM "ParentWallet" pw WHERE pw."parentId" = t."parentId")
          GROUP BY t."parentId"
        ),
        effective_wallets AS (
          SELECT pw."parentId", pw."netUZS" AS net FROM "ParentWallet" pw
          UNION ALL
          SELECT cl."parentId", cl.net FROM cold_ledger cl
        )
        SELECT
          ew."parentId"::text AS "parentId",
          (-ew.net)::text AS "debtUZS",
          u."fullName" AS "fullName",
          u."phone" AS "phone"
        FROM effective_wallets ew
        JOIN "Parent" p ON p."id" = ew."parentId"
        JOIN "User" u ON u."id" = p."userId"
        WHERE ew.net < 0
        ORDER BY -ew.net DESC, ew."parentId" ASC
        LIMIT 20
      `),
    ]);

    return {
      period,
      timeZone: window.timeZone,
      from: window.from,
      to: new Date(window.toExclusive.getTime() - 1),
      familyDebt: walletSummary.familyDebt,
      debtorCount: walletSummary.debtorCount,
      familyDepositCredit: walletSummary.familyDepositCredit,
      performedServiceFeesInPeriod: periodMetrics.netPerformedServiceFees,
      grossSessionChargesInPeriod: periodMetrics.grossPerformedServiceFees,
      chargeReversalsInPeriod: periodMetrics.chargeReversals,
      refundsInPeriod: periodMetrics.refunds,
      topDebtors: topDebtorRows.map((row) => ({
        parentId: row.parentId,
        debt: toSafeMoneyNumber(BigInt(row.debtUZS), 'topDebtor.debt'),
        fullName: row.fullName,
        phone: row.phone,
      })),
    };
  }

  async listPaginatedDebtors(page = 1, limit = 50) {
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const offset = (safePage - 1) * safeLimit;

    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          parentId: string;
          netUZS: string;
          fullName: string;
          phone: string;
        }>
      >(Prisma.sql`
        WITH cold_ledger AS (
          SELECT
            t."parentId",
            SUM(
              CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
            )::bigint AS net
          FROM "Transaction" t
          WHERE t."parentId" IS NOT NULL
            AND t."type" <> 'EXPENSE'
            AND NOT EXISTS (SELECT 1 FROM "ParentWallet" pw WHERE pw."parentId" = t."parentId")
          GROUP BY t."parentId"
        ),
        effective_wallets AS (
          SELECT pw."parentId", pw."netUZS" AS net FROM "ParentWallet" pw
          UNION ALL
          SELECT cl."parentId", cl.net FROM cold_ledger cl
        )
        SELECT
          ew."parentId"::text AS "parentId",
          ew.net::text AS "netUZS",
          u."fullName" AS "fullName",
          u."phone" AS "phone"
        FROM effective_wallets ew
        JOIN "Parent" p ON p."id" = ew."parentId"
        JOIN "User" u ON u."id" = p."userId"
        WHERE ew.net < 0
        ORDER BY ew.net ASC, ew."parentId" ASC
        LIMIT ${safeLimit} OFFSET ${offset}
      `),
      this.prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
        WITH cold_ledger AS (
          SELECT
            t."parentId",
            SUM(
              CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END
            )::bigint AS net
          FROM "Transaction" t
          WHERE t."parentId" IS NOT NULL
            AND t."type" <> 'EXPENSE'
            AND NOT EXISTS (SELECT 1 FROM "ParentWallet" pw WHERE pw."parentId" = t."parentId")
          GROUP BY t."parentId"
        ),
        effective_wallets AS (
          SELECT pw."parentId", pw."netUZS" AS net FROM "ParentWallet" pw
          UNION ALL
          SELECT cl."parentId", cl.net FROM cold_ledger cl
        )
        SELECT COUNT(*) FILTER (WHERE ew.net < 0)::int AS total
        FROM effective_wallets ew
      `),
    ]);

    const total = countRows[0]?.total ?? 0;
    const parentIds = rows.map((r) => r.parentId);
    const childrenByParent = new Map<
      string,
      Array<{ id: string; firstName: string; lastName: string; fullName: string }>
    >();

    if (parentIds.length > 0) {
      const links = await this.prisma.childParent.findMany({
        where: { parentId: { in: parentIds } },
        select: {
          parentId: true,
          child: { select: { id: true, firstName: true, lastName: true } },
        },
        orderBy: [{ isPrimary: 'desc' }, { childId: 'asc' }],
      });
      for (const link of links) {
        const list = childrenByParent.get(link.parentId) ?? [];
        list.push({
          id: link.child.id,
          firstName: link.child.firstName,
          lastName: link.child.lastName,
          fullName: `${link.child.firstName} ${link.child.lastName}`.trim(),
        });
        childrenByParent.set(link.parentId, list);
      }
    }

    const items = rows.map((row) => {
      const net = toSafeMoneyNumber(BigInt(row.netUZS), 'debtor.net');
      return {
        parentId: row.parentId,
        debt: Math.max(-net, 0),
        balance: Math.max(net, 0),
        net,
        parent: {
          id: row.parentId,
          fullName: row.fullName,
          phone: row.phone,
        },
        children: childrenByParent.get(row.parentId) ?? [],
      };
    });

    return {
      items,
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async getAttendanceAnalytics(period: AnalyticsPeriod, from?: string, to?: string) {
    const window = await this.resolveAnalyticsWindow(period, from, to);
    const range = { gte: window.from, lt: window.toExclusive };
    const [byStatus, bySpecialist] = await this.prisma.$transaction([
      this.prisma.attendance.groupBy({
        by: ['status'],
        where: { date: range },
        _count: { id: true },
        orderBy: { status: 'asc' },
      }),
      this.prisma.attendance.groupBy({
        by: ['specialistId'],
        where: { date: range, specialistId: { not: null } },
        _count: { id: true },
        orderBy: [{ _count: { id: 'desc' } }, { specialistId: 'asc' }],
        take: 10,
      }),
    ]);
    return {
      period,
      timeZone: window.timeZone,
      from: window.from,
      to: new Date(window.toExclusive.getTime() - 1),
      byStatus,
      bySpecialist,
    };
  }

  async getChildrenAnalytics(period: AnalyticsPeriod, from?: string, to?: string) {
    const window = await this.resolveAnalyticsWindow(period, from, to);
    const [byStatus, newEnrollments, byGender] = await this.prisma.$transaction([
      this.prisma.child.groupBy({ by: ['status'], _count: { id: true }, orderBy: { status: 'asc' } }),
      this.prisma.child.count({ where: { createdAt: { gte: window.from, lt: window.toExclusive } } }),
      this.prisma.child.groupBy({ by: ['gender'], _count: { id: true }, orderBy: { gender: 'asc' } }),
    ]);
    return {
      period,
      timeZone: window.timeZone,
      from: window.from,
      to: new Date(window.toExclusive.getTime() - 1),
      byStatus,
      newEnrollments,
      byGender,
    };
  }

  async getSpecialistsAnalytics() {
    const [byStatus, attendanceBySpecialist] = await this.prisma.$transaction([
      this.prisma.specialist.groupBy({ by: ['status'], _count: { id: true }, orderBy: { status: 'asc' } }),
      this.prisma.attendance.groupBy({
        by: ['specialistId'],
        where: { specialistId: { not: null } },
        _count: { id: true },
        orderBy: [{ _count: { id: 'desc' } }, { specialistId: 'asc' }],
        take: 20,
      }),
    ]);
    return { byStatus, attendanceBySpecialist };
  }

  async getNotificationStatsAnalytics() {
    const [byType, byChannel, deliveryStatus, total, unread] = await this.prisma.$transaction([
      this.prisma.notification.groupBy({ by: ['type'], _count: { _all: true }, orderBy: { type: 'asc' } }),
      this.prisma.notificationDelivery.groupBy({ by: ['channel'], _count: { _all: true }, orderBy: { channel: 'asc' } }),
      this.prisma.notificationDelivery.groupBy({ by: ['status'], _count: { _all: true }, orderBy: { status: 'asc' } }),
      this.prisma.notification.count(),
      this.prisma.notification.count({ where: { readAt: null } }),
    ]);
    return { total, unread, byType, byChannel, deliveryStatus };
  }

  async getFinancialReport(filter: FinancialReportFilter) {
    const timeZone = await this.resolveCenterTimeZone();
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const offset = (page - 1) * limit;

    const rawType = filter.type ?? filter.status;
    let resolvedType: TransactionType | undefined;
    if (rawType !== undefined) {
      if (!VALID_TRANSACTION_TYPES.has(rawType)) {
        throw new BadRequestException({
          code: DomainErrorCode.VALIDATION_ERROR,
          message: `Noto'g'ri tranzaksiya turi filtri: ${rawType}`,
        });
      }
      resolvedType = rawType as TransactionType;
    }

    const range = this.resolveFilterDateRange(filter.from, filter.to, timeZone);

    // Single shared SQL WHERE predicate for items, total, and summary (never overrides type!)
    const conditions: Prisma.Sql[] = [];
    if (filter.parentId) {
      conditions.push(Prisma.sql`t."parentId" = ${filter.parentId}::uuid`);
    }
    if (filter.childId) {
      conditions.push(Prisma.sql`t."childId" = ${filter.childId}::uuid`);
    }
    if (resolvedType) {
      conditions.push(Prisma.sql`t."type" = ${resolvedType}::"TransactionType"`);
    }
    if (range?.gte && range?.lte) {
      const gtePg = this.pgUtcTimestamp(range.gte);
      const ltePg = this.pgUtcTimestamp(range.lte);
      conditions.push(
        Prisma.sql`((t."occurredAt" >= ${gtePg} AND t."occurredAt" <= ${ltePg}) OR (t."occurredAt" IS NULL AND t."createdAt" >= ${gtePg} AND t."createdAt" <= ${ltePg}))`,
      );
    } else if (range?.gte) {
      const gtePg = this.pgUtcTimestamp(range.gte);
      conditions.push(
        Prisma.sql`(t."occurredAt" >= ${gtePg} OR (t."occurredAt" IS NULL AND t."createdAt" >= ${gtePg}))`,
      );
    } else if (range?.lte) {
      const ltePg = this.pgUtcTimestamp(range.lte);
      conditions.push(
        Prisma.sql`(t."occurredAt" <= ${ltePg} OR (t."occurredAt" IS NULL AND t."createdAt" <= ${ltePg}))`,
      );
    }

    const whereSql =
      conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

    const prismaWhereParts: Prisma.TransactionWhereInput[] = [];
    if (filter.parentId) prismaWhereParts.push({ parentId: filter.parentId });
    if (filter.childId) prismaWhereParts.push({ childId: filter.childId });
    if (resolvedType) prismaWhereParts.push({ type: resolvedType });
    if (range) {
      prismaWhereParts.push({
        OR: [
          { occurredAt: range },
          { AND: [{ occurredAt: null }, { createdAt: range }] },
        ],
      });
    }
    const prismaWhere: Prisma.TransactionWhereInput = prismaWhereParts.length
      ? { AND: prismaWhereParts }
      : {};

    const [items, summaryRows, totalPaymentsRows] = await Promise.all([
      this.prisma.transaction.findMany({
        where: prismaWhere,
        select: {
          ...TRANSACTION_SELECT,
          parent: {
            select: {
              id: true,
              user: { select: { fullName: true, phone: true } },
            },
          },
          child: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: [{ occurredAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
      }),
      this.prisma.$queryRaw<
        Array<{
          total: number;
          totalIn: string;
          totalOut: string;
          paymentsTotal: string;
          refundsTotal: string;
          grossSessionChargesTotal: string;
          chargeReversalsTotal: string;
          adjustmentsNet: string;
          expensesTotal: string;
        }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."direction" = 'IN' AND t."type" <> 'EXPENSE'), 0::bigint)::text AS "totalIn",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."direction" = 'OUT' AND t."type" <> 'EXPENSE'), 0::bigint)::text AS "totalOut",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'PAYMENT' AND t."direction" = 'IN'), 0::bigint)::text AS "paymentsTotal",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'REFUND' AND t."direction" = 'OUT'), 0::bigint)::text AS "refundsTotal",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'SESSION_CHARGE' AND t."direction" = 'OUT' AND t."reversesId" IS NULL), 0::bigint)::text AS "grossSessionChargesTotal",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'SESSION_CHARGE' AND t."direction" = 'IN' AND t."reversesId" IS NOT NULL), 0::bigint)::text AS "chargeReversalsTotal",
          COALESCE(SUM(CASE WHEN t."direction" = 'IN' THEN t."amount"::bigint ELSE -t."amount"::bigint END) FILTER (WHERE t."type" = 'ADJUSTMENT'), 0::bigint)::text AS "adjustmentsNet",
          COALESCE(SUM(t."amount"::bigint) FILTER (WHERE t."type" = 'EXPENSE'), 0::bigint)::text AS "expensesTotal"
        FROM "Transaction" t
        ${whereSql}
      `),
      this.prisma.payment.aggregate({
        where: {
          ...(filter.parentId ? { parentId: filter.parentId } : {}),
          ...(filter.childId ? { childId: filter.childId } : {}),
          ...(range ? { paidAt: range } : {}),
        },
        _sum: { amount: true },
      }),
    ]);

    const agg = summaryRows[0];
    const total = agg?.total ?? 0;
    const totalIn = toSafeMoneyNumber(BigInt(agg?.totalIn ?? '0'), 'summary.totalIn');
    const totalOut = toSafeMoneyNumber(BigInt(agg?.totalOut ?? '0'), 'summary.totalOut');
    const paymentsTotal = toSafeMoneyNumber(BigInt(agg?.paymentsTotal ?? '0'), 'summary.paymentsTotal');
    const refundsTotal = toSafeMoneyNumber(BigInt(agg?.refundsTotal ?? '0'), 'summary.refundsTotal');
    const grossSessionChargesTotal = toSafeMoneyNumber(
      BigInt(agg?.grossSessionChargesTotal ?? '0'),
      'summary.grossSessionChargesTotal',
    );
    const chargeReversalsTotal = toSafeMoneyNumber(
      BigInt(agg?.chargeReversalsTotal ?? '0'),
      'summary.chargeReversalsTotal',
    );
    const adjustmentsNet = toSafeMoneyNumber(BigInt(agg?.adjustmentsNet ?? '0'), 'summary.adjustmentsNet');
    const expensesTotal = toSafeMoneyNumber(BigInt(agg?.expensesTotal ?? '0'), 'summary.expensesTotal');
    const cashReceiptsByPaidAt = toSafeMoneyNumber(totalPaymentsRows._sum.amount ?? 0, 'cashReceiptsByPaidAt');

    return {
      items: items.map((row) => ({
        ...presentTransactionDto(row),
        parent: row.parent
          ? {
              id: row.parent.id,
              fullName: row.parent.user.fullName,
              phone: row.parent.user.phone,
            }
          : null,
        child: row.child
          ? {
              id: row.child.id,
              firstName: row.child.firstName,
              lastName: row.child.lastName,
              fullName: `${row.child.firstName} ${row.child.lastName}`.trim(),
            }
          : null,
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      summary: {
        totalIn,
        totalOut,
        net: totalIn - totalOut,
        cashReceiptsByPaidAt,
        paymentsTotal,
        refundsTotal,
        grossSessionChargesTotal,
        chargeReversalsTotal,
        netPerformedServiceFees: grossSessionChargesTotal - chargeReversalsTotal,
        adjustmentsNet,
        expensesTotal,
      },
    };
  }

  async getAttendanceReport(filter: GenericReportFilter) {
    const timeZone = await this.resolveCenterTimeZone();
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const range = this.resolveFilterDateRange(filter.from, filter.to, timeZone);

    if (filter.status && !VALID_ATTENDANCE_STATUSES.has(filter.status)) {
      throw new BadRequestException({
        code: DomainErrorCode.VALIDATION_ERROR,
        message: `Noto'g'ri davomat statusi: ${filter.status}`,
      });
    }

    const where: Prisma.AttendanceWhereInput = {
      ...(range ? { date: range } : {}),
      ...(filter.childId ? { childId: filter.childId } : {}),
      ...(filter.specialistId ? { specialistId: filter.specialistId } : {}),
      ...(filter.status ? { status: filter.status as AttendanceStatus } : {}),
    };

    const [items, total, byStatus] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where,
        select: {
          id: true,
          appointmentId: true,
          childId: true,
          specialistId: true,
          date: true,
          status: true,
          note: true,
          createdAt: true,
          child: { select: { id: true, firstName: true, lastName: true } },
          specialist: { select: { id: true, user: { select: { fullName: true } } } },
        },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.attendance.count({ where }),
      this.prisma.attendance.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        orderBy: { status: 'asc' },
      }),
    ]);

    return {
      items: items.map((row) => ({
        ...row,
        child: { ...row.child, fullName: `${row.child.firstName} ${row.child.lastName}`.trim() },
        specialist: row.specialist ? { ...row.specialist, fullName: row.specialist.user.fullName } : null,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      byStatus,
    };
  }

  async getChildrenReport(filter: GenericReportFilter) {
    const timeZone = await this.resolveCenterTimeZone();
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const range = this.resolveFilterDateRange(filter.from, filter.to, timeZone);

    if (filter.status && !VALID_CHILD_STATUSES.has(filter.status)) {
      throw new BadRequestException({
        code: DomainErrorCode.VALIDATION_ERROR,
        message: `Noto'g'ri bola statusi: ${filter.status}`,
      });
    }

    const where: Prisma.ChildWhereInput = {
      ...(range ? { createdAt: range } : {}),
      ...(filter.status ? { status: filter.status as ChildStatus } : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.child.findMany({
        where,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          birthDate: true,
          gender: true,
          status: true,
          createdAt: true,
          parents: {
            select: {
              id: true,
              parentId: true,
              relationship: true,
              isPrimary: true,
              parent: {
                select: {
                  id: true,
                  user: { select: { fullName: true, phone: true } },
                },
              },
            },
          },
          _count: { select: { attendances: true, assessments: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.child.count({ where }),
    ]);

    return {
      items: items.map((row) => ({
        ...row,
        fullName: `${row.firstName} ${row.lastName}`.trim(),
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getSpecialistsReport(filter: GenericReportFilter) {
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));

    if (filter.status && !VALID_SPECIALIST_STATUSES.has(filter.status)) {
      throw new BadRequestException({
        code: DomainErrorCode.VALIDATION_ERROR,
        message: `Noto'g'ri mutaxassis statusi: ${filter.status}`,
      });
    }

    const where: Prisma.SpecialistWhereInput = {
      ...(filter.specialistId ? { id: filter.specialistId } : {}),
      ...(filter.status ? { status: filter.status as SpecialistStatus } : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.specialist.findMany({
        where,
        select: {
          id: true,
          specialization: true,
          experienceYears: true,
          status: true,
          createdAt: true,
          user: { select: { fullName: true, phone: true, status: true } },
          _count: { select: { attendances: true, assessments: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.specialist.count({ where }),
    ]);

    return {
      items: items.map((row) => ({
        ...row,
        fullName: row.user.fullName,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getProgressReport(filter: GenericReportFilter) {
    const timeZone = await this.resolveCenterTimeZone();
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const range = this.resolveFilterDateRange(filter.from, filter.to, timeZone);

    const where: Prisma.ProgressEntryWhereInput = {
      ...(range ? { occurredAt: range } : {}),
      ...(filter.childId ? { childId: filter.childId } : {}),
      ...(filter.specialistId ? { specialistId: filter.specialistId } : {}),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.progressEntry.findMany({
        where,
        include: PROGRESS_INCLUDE,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.progressEntry.count({ where }),
    ]);

    return {
      items: items.map((row) => presentProgressDto(row)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getNotificationsReport(filter: GenericReportFilter) {
    const timeZone = await this.resolveCenterTimeZone();
    const page = Math.max(1, Math.trunc(filter.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const range = this.resolveFilterDateRange(filter.from, filter.to, timeZone);

    const where: Prisma.NotificationDeliveryWhereInput = {
      ...(range ? { createdAt: range } : {}),
      ...(filter.status ? { status: filter.status as NotificationDeliveryStatus } : {}),
    };

    const [deliveries, total, byStatus] = await this.prisma.$transaction([
      this.prisma.notificationDelivery.findMany({
        where,
        select: {
          id: true,
          notificationId: true,
          channel: true,
          status: true,
          attemptCount: true,
          sentAt: true,
          failedAt: true,
          createdAt: true,
          notification: {
            select: {
              type: true,
              title: true,
              user: { select: { id: true, fullName: true, phone: true } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.notificationDelivery.count({ where }),
      this.prisma.notificationDelivery.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        orderBy: { status: 'asc' },
      }),
    ]);

    return {
      items: deliveries,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      byStatus,
    };
  }

  /**
   * Direct SQL payment receipt sum helper reused across tests/reporting.
   */
  async getPaymentsPage(parentId?: string, childId?: string, page = 1, limit = 50, from?: string, to?: string) {
    const timeZone = await this.resolveCenterTimeZone();
    const safeLimit = Math.min(100, Math.max(1, limit));
    const paidAtRange = this.resolveFilterDateRange(from, to, timeZone);
    const where: Prisma.PaymentWhereInput = {
      ...(parentId ? { parentId } : {}),
      ...(childId ? { childId } : {}),
      ...(paidAtRange ? { paidAt: paidAtRange } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        select: PAYMENT_SELECT,
        orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.payment.count({ where }),
    ]);
    return {
      items: items.map((item) => presentPaymentDto(item)),
      meta: { page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }
}
