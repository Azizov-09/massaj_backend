import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { ParentTransactionsQueryDto } from '../finance/dto/finance.dto';
import { PortalPageQueryDto } from './dto/portals.dto';
import { PortalsService } from './portals.service';

@ApiTags('Role Portals')
@ApiBearerAuth()
@Controller()
export class PortalsController {
  constructor(private readonly portals: PortalsService) {}

  @Roles(Role.PARENT)
  @Get('parent/my-children')
  @ApiOperation({ summary: 'Parent Portal: My Children (flat DTO, paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated list of children belonging to authenticated parent.' })
  children(@Query() query: PortalPageQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentChildren(user.id, query.page, query.limit);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-attendances')
  @ApiOperation({ summary: 'Parent Portal: My Children Attendances (paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated attendance logs for parent children.' })
  attendances(@Query() query: PortalPageQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentAttendances(user.id, query.page, query.limit);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-assessments')
  @ApiOperation({ summary: 'Parent Portal: My Children Assessments (paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated clinical assessments for parent children.' })
  assessments(@Query() query: PortalPageQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentAssessments(user.id, query.page, query.limit);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-progress')
  @ApiOperation({ summary: 'Parent Portal: My Children Milestones (paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated progress milestones for parent children.' })
  progress(@Query() query: PortalPageQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentProgress(user.id, query.page, query.limit);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-payments')
  @ApiOperation({ summary: 'Parent Portal: My Own Payment History (paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated payment records belonging strictly to authenticated parent.' })
  payments(@Query() query: ParentTransactionsQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentPayments(user.id, query);
  }

  @Roles(Role.PARENT)
  @Get('parent/my-balance')
  @ApiOperation({ summary: 'Parent Portal: My Own Family Wallet State' })
  @ApiResponse({ status: 200, description: 'Authenticated parent wallet balance/debt/net.' })
  async balance(@CurrentUser() user: RequestUser) {
    const state = await this.portals.parentState(user.id);
    return {
      parentId: state.parentId,
      balance: state.balance,
      debt: state.debt,
      net: state.net,
    };
  }

  @Roles(Role.PARENT)
  @Get('parent/my-debt')
  @ApiOperation({ summary: 'Parent Portal: My Own Outstanding Debt' })
  @ApiResponse({ status: 200, description: 'Authenticated parent debt/balance/net.' })
  async debt(@CurrentUser() user: RequestUser) {
    const state = await this.portals.parentState(user.id);
    return {
      parentId: state.parentId,
      debt: state.debt,
      balance: state.balance,
      net: state.net,
    };
  }

  @Roles(Role.PARENT)
  @Get('parent/my-transactions')
  @ApiOperation({ summary: 'Parent Portal: My Own Family Ledger Transactions (paginated)' })
  @ApiResponse({ status: 200, description: 'Paginated family ledger entries in stable occurredAt+id order.' })
  myTransactions(@Query() query: ParentTransactionsQueryDto, @CurrentUser() user: RequestUser) {
    return this.portals.parentTransactions(user.id, query);
  }
}
