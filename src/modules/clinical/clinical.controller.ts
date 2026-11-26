import { Body, Controller, Get, GoneException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { RequestUser } from '../../common/types/request-user.type';
import {
  AttendanceListQueryDto,
  ChildClinicalHistoryQueryDto,
  ClinicalListQueryDto,
  CreateAssessmentDto,
  CreateProgressDto,
  UpdateAssessmentDto,
  UpdateProgressDto,
} from './dto/clinical.dto';
import { ClinicalService } from './clinical.service';

@ApiTags('Clinical Records')
@ApiBearerAuth()
@Controller()
export class ClinicalController {
  constructor(private readonly clinical: ClinicalService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Post('attendance')
  @ApiOperation({ summary: 'Retired legacy attendance endpoint (returns 410 Gone)' })
  attendance() {
    throw new GoneException({
      code: DomainErrorCode.LEGACY_ATTENDANCE_RETIRED,
      message: 'Eski POST /attendance bekor qilingan. POST /appointments/:id/attendance dan foydalaning',
    });
  }

  @Get('attendance')
  @ApiOperation({ summary: 'List Accessible Attendance With Child, Specialist, Appointment And Service' })
  @ApiResponse({ status: 200, description: 'Paginated attendance records with identity relations.' })
  listAttendance(@Query() query: AttendanceListQueryDto, @CurrentUser() user: RequestUser) {
    return this.clinical.listAttendance(query, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Patch('attendance/:id')
  @ApiOperation({ summary: 'Retired legacy attendance edit endpoint (returns 410 Gone)' })
  @ApiParam({ name: 'id', description: 'Attendance UUID' })
  updateAttendance() {
    throw new GoneException({
      code: DomainErrorCode.LEGACY_ATTENDANCE_RETIRED,
      message: 'Eski PATCH /attendance/:id bekor qilingan. POST /appointments/:id/attendance dan foydalaning',
    });
  }

  @Get('children/:childId/attendance')
  @ApiOperation({ summary: 'List Attendance records for a Child (paginated)' })
  @ApiParam({ name: 'childId', description: 'Child UUID' })
  @ApiResponse({ status: 200, description: 'Paginated attendance records for child.' })
  attendances(
    @Param('childId', ParseUUIDPipe) childId: string,
    @Query() query: ChildClinicalHistoryQueryDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.clinical.attendances(childId, user, query);
  }

  @Get('children/:childId/assessments')
  @ApiOperation({ summary: 'List Clinical Assessments for a Child (paginated)' })
  @ApiParam({ name: 'childId', description: 'Child UUID' })
  @ApiResponse({ status: 200, description: 'Paginated assessments for child.' })
  assessments(
    @Param('childId', ParseUUIDPipe) childId: string,
    @Query() query: ChildClinicalHistoryQueryDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.clinical.assessments(childId, user, query);
  }

  @Get('assessments')
  @ApiOperation({ summary: 'List Accessible Assessments With Child And Specialist Identities' })
  listAssessments(@Query() query: ClinicalListQueryDto, @CurrentUser() user: RequestUser) {
    return this.clinical.listAssessments(query, user);
  }

  @Get('assessments/:id')
  @ApiOperation({ summary: 'Get Assessment Details With Relations' })
  assessmentById(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser) {
    return this.clinical.assessmentById(id, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Post('assessments')
  @ApiOperation({ summary: 'Create Clinical Assessment' })
  @ApiResponse({ status: 201, description: 'Assessment created.' })
  assessment(@Body() dto: CreateAssessmentDto, @CurrentUser() user: RequestUser) {
    return this.clinical.createAssessment(dto, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Patch('assessments/:id')
  @ApiOperation({ summary: 'Update Clinical Assessment' })
  @ApiParam({ name: 'id', description: 'Assessment UUID' })
  @ApiResponse({ status: 200, description: 'Assessment updated.' })
  updateAssessment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateAssessmentDto, @CurrentUser() user: RequestUser) {
    return this.clinical.updateAssessment(id, dto, user);
  }

  @Get('children/:childId/progress')
  @ApiOperation({ summary: 'Get Child Developmental Progress Milestones (paginated)' })
  @ApiParam({ name: 'childId', description: 'Child UUID' })
  @ApiResponse({ status: 200, description: 'Paginated progress milestones for child.' })
  progress(
    @Param('childId', ParseUUIDPipe) childId: string,
    @Query() query: ChildClinicalHistoryQueryDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.clinical.progress(childId, user, query);
  }

  @Get('progress')
  @ApiOperation({ summary: 'List Accessible Progress Records With Child And Specialist Identities' })
  listProgress(@Query() query: ClinicalListQueryDto, @CurrentUser() user: RequestUser) {
    return this.clinical.listProgress(query, user);
  }

  @Get('progress/:id')
  @ApiOperation({ summary: 'Get Progress Details With Relations' })
  progressById(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser) {
    return this.clinical.progressById(id, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Post('progress')
  @ApiOperation({ summary: 'Log New Progress Milestone' })
  @ApiResponse({ status: 201, description: 'Progress milestone saved.' })
  createProgress(@Body() dto: CreateProgressDto, @CurrentUser() user: RequestUser) {
    return this.clinical.createProgress(dto, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.SPECIALIST)
  @Patch('progress/:id')
  @ApiOperation({ summary: 'Update Progress Milestone' })
  @ApiParam({ name: 'id', description: 'Progress UUID' })
  @ApiResponse({ status: 200, description: 'Progress updated.' })
  updateProgress(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProgressDto, @CurrentUser() user: RequestUser) {
    return this.clinical.updateProgress(id, dto, user);
  }

}
