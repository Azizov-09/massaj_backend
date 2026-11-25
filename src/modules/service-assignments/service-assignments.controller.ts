import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { CreateServiceAssignmentDto, ExtendServiceAssignmentDto } from './dto/service-assignments.dto';
import { ServiceAssignmentsService } from './service-assignments.service';

@ApiTags('Service Assignments')
@ApiBearerAuth()
@Controller()
export class ServiceAssignmentsController {
  constructor(private readonly serviceAssignments: ServiceAssignmentsService) {}

  @Post('service-assignments')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Assign a service course to a child and reserve N appointments' })
  create(@Body() dto: CreateServiceAssignmentDto, @CurrentUser() user: RequestUser) {
    return this.serviceAssignments.create(dto, user);
  }

  @Post('service-assignments/:id/extend')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @ApiParam({ name: 'id', description: 'ServiceAssignment UUID' })
  @ApiOperation({ summary: 'Extend an existing assignment with additional sessions and reservations' })
  extend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtendServiceAssignmentDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.serviceAssignments.extend(id, dto, user);
  }

  @Get('children/:childId/service-assignments')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.PARENT)
  @ApiParam({ name: 'childId', description: 'Child UUID' })
  @ApiOperation({ summary: 'List service assignments for a child (OWNER or authorized PARENT)' })
  listForChild(
    @Param('childId', ParseUUIDPipe) childId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.serviceAssignments.listForChild(childId, user);
  }
}
