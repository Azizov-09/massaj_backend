import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';

@Module({
  imports: [NotificationsModule],
  controllers: [AppointmentsController],
  providers: [AppointmentsService, AppointmentSchedulingService],
  exports: [AppointmentsService, AppointmentSchedulingService],
})
export class AppointmentsModule {}
