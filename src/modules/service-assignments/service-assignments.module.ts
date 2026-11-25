import { Module } from '@nestjs/common';
import { AppointmentsModule } from '../appointments/appointments.module';
import { ChildrenModule } from '../children/children.module';
import { ServiceAssignmentsController } from './service-assignments.controller';
import { ServiceAssignmentsService } from './service-assignments.service';

@Module({
  imports: [ChildrenModule, AppointmentsModule],
  controllers: [ServiceAssignmentsController],
  providers: [ServiceAssignmentsService],
  exports: [ServiceAssignmentsService],
})
export class ServiceAssignmentsModule {}
