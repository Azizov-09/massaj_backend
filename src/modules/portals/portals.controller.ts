import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { ParentTransactionsQueryDto } from '../finance/dto/finance.dto';
import { PortalsService } from './portals.service';

@ApiTags('Role Portals')
@ApiBearerAuth()
@Controller()
export class PortalsController {
  constructor(private readonly portals: PortalsService) {}

  // PARENT PORTAL
  @Roles(Role.PARENT)
  @Get('parent/my-children')
  @ApiOperation({ summary: 'Parent Portal: My Children' })
  @ApiResponse({ status: 200, description: 'List of children belonging to authenticated parent.' })
  children(@CurrentUser() user: RequestUser) {
    return this.portals.parentChildren(user.id);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-attendances')
  @ApiOperation({ summary: 'Parent Portal: My Children Attendances' })
  @ApiResponse({ status: 200, description: 'Attendance logs for parent children.' })
  attendances(@CurrentUser() user: RequestUser) {
    return this.portals.parentAttendances(user.id);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-assessments')
  @ApiOperation({ summary: 'Parent Portal: My Children Assessments' })
  @ApiResponse({ status: 200, description: 'Clinical assessments for parent children.' })
  assessments(@CurrentUser() user: RequestUser) {
    return this.portals.parentAssessments(user.id);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-progress')
  @ApiOperation({ summary: 'Parent Portal: My Children Milestones' })
  @ApiResponse({ status: 200, description: 'Progress milestones for parent children.' })
  progress(@CurrentUser() user: RequestUser) {
    return this.portals.parentProgress(user.id);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-payments')
  @ApiOperation({ summary: 'Parent Portal: My Payment History' })
  @ApiResponse({ status: 200, description: 'Payment records made by parent.' })
  payments(@CurrentUser() user: RequestUser) {
    return this.portals.parentPayments(user.id);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-balance')
  @ApiOperation({ summary: 'Parent Portal: My Current Balance' })
  @ApiResponse({ status: 200, description: 'Current available monetary credit.' })
  async balance(@CurrentUser() user: RequestUser) {
    const state = await this.portals.parentState(user.id);
    return { balance: state.balance };
  }

  @Roles(Role.PARENT)
  @Get('parent/my-debt')
  @ApiOperation({ summary: 'Parent Portal: My Outstanding Debt' })
  @ApiResponse({ status: 200, description: 'Current negative balance or unpaid services.' })
  async debt(@CurrentUser() user: RequestUser) {
    const state = await this.portals.parentState(user.id);
    return { debt: state.debt };
  }

  @Roles(Role.PARENT)
  @Get('parent/my-transactions')
  @ApiOperation({ summary: 'Parent Portal: My Family Ledger Transactions' })
  @ApiResponse({ status: 200, description: 'Paginated family ledger entries in stable occurredAt+id order.' })
  myTransactions(@Query() query: ParentTransactionsQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentTransactions(user.id, query);
  }
}
