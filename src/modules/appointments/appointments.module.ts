import { Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';
import { AttendanceCommandController } from './attendance-command.controller';
import { AttendanceCommitService } from './attendance-commit.service';

@Module({
  imports: [NotificationsModule, FinanceModule],
  controllers: [AppointmentsController, AttendanceCommandController],
  providers: [AppointmentsService, AppointmentSchedulingService, AttendanceCommitService],
  exports: [AppointmentsService, AppointmentSchedulingService, AttendanceCommitService],
})
export class AppointmentsModule {}
