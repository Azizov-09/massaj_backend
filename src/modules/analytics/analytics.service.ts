import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AnalyticsPeriod, ReportingQueryService } from '../reporting/reporting-query.service';

@Injectable()
export class AnalyticsService {
  private readonly reporting: ReportingQueryService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() reporting?: ReportingQueryService,
  ) {
    this.reporting = reporting ?? new ReportingQueryService(prisma);
  }

  dashboard() {
    return this.reporting.getDashboardMetrics();
  }

  revenue(period: AnalyticsPeriod, from?: string, to?: string) {
    return this.reporting.getRevenueAnalytics(period, from, to);
  }

  debt(period: AnalyticsPeriod, from?: string, to?: string) {
    return this.reporting.getDebtAnalytics(period, from, to);
  }

  attendance(period: AnalyticsPeriod, from?: string, to?: string) {
    return this.reporting.getAttendanceAnalytics(period, from, to);
  }

  children(period: AnalyticsPeriod, from?: string, to?: string) {
    return this.reporting.getChildrenAnalytics(period, from, to);
  }

  specialists() {
    return this.reporting.getSpecialistsAnalytics();
  }

  notificationStats() {
    return this.reporting.getNotificationStatsAnalytics();
  }
}
