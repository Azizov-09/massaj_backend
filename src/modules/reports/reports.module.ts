import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { ReportingModule } from '../reporting/reporting.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  imports: [PrismaModule, ReportingModule],
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
