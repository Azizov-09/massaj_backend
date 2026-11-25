import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { AttendanceCommitService } from './attendance-commit.service';
import { CommitAttendanceDto } from './dto/appointments.dto';

@ApiTags('Appointments')
@ApiBearerAuth()
@Controller('appointments')
export class AttendanceCommandController {
  constructor(private readonly attendanceCommit: AttendanceCommitService) {}

  @Post(':id/attendance')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiParam({ name: 'id', description: 'Appointment UUID' })
  @ApiOperation({
    summary: 'Atomically commit attendance (PRESENT/ABSENT), session count, ledger charge/reversal, and family wallet',
  })
  commit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CommitAttendanceDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.attendanceCommit.commit(id, dto, user);
  }
}
