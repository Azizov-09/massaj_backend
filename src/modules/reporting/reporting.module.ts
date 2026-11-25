import { Module } from '@nestjs/common';
import { PrismaModule } from '../../database/prisma.module';
import { ReportingQueryService } from './reporting-query.service';

@Module({
  imports: [PrismaModule],
  providers: [ReportingQueryService],
  exports: [ReportingQueryService],
})
export class ReportingModule {}
