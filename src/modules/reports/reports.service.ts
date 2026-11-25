import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  FinancialReportFilter,
  GenericReportFilter,
  ReportingQueryService,
} from '../reporting/reporting-query.service';

export type ReportFilter = FinancialReportFilter & GenericReportFilter;

@Injectable()
export class ReportsService {
  private readonly reporting: ReportingQueryService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() reporting?: ReportingQueryService,
  ) {
    this.reporting = reporting ?? new ReportingQueryService(prisma);
  }

  financial(filter: FinancialReportFilter) {
    return this.reporting.getFinancialReport(filter);
  }

  attendance(filter: GenericReportFilter) {
    return this.reporting.getAttendanceReport(filter);
  }

  children(filter: GenericReportFilter) {
    return this.reporting.getChildrenReport(filter);
  }

  specialists(filter: GenericReportFilter) {
    return this.reporting.getSpecialistsReport(filter);
  }

  progress(filter: GenericReportFilter) {
    return this.reporting.getProgressReport(filter);
  }

  notifications(filter: GenericReportFilter) {
    return this.reporting.getNotificationsReport(filter);
  }
}
