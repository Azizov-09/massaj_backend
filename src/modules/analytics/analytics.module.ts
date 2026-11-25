import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { ReportingModule } from '../reporting/reporting.module';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

@Module({
  imports: [PrismaModule, ReportingModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService],
})
export class AnalyticsModule {}
