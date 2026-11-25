import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReportingModule } from '../reporting/reporting.module';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
@Module({
  imports: [NotificationsModule, ReportingModule],
  controllers: [FinanceController],
  providers: [FinanceService],
  exports: [FinanceService],
})
export class FinanceModule {}
