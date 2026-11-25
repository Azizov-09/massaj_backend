import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { DebtorsQueryDto, FinanceQueryDto, RecordPaymentDto, RefundDto, TopUpWalletDto } from './dto/finance.dto';
import { FinanceService } from './finance.service';

@ApiTags('Finance')
@ApiBearerAuth()
@Controller()
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Post('payments/top-up')
  @ApiOperation({ summary: 'Top up family wallet (ParentWallet) without childId' })
  @ApiResponse({ status: 201, description: 'Family wallet credited atomically.' })
  topUp(@Body() dto: TopUpWalletDto, @CurrentUser() user: RequestUser) {
    return this.finance.topUpWallet(dto, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Post('payments')
  @ApiOperation({ summary: 'Record payment (delegates to family wallet top-up)' })
  @ApiResponse({ status: 201, description: 'Payment recorded and wallet updated.' })
  payment(@Body() dto: RecordPaymentDto, @CurrentUser() user: RequestUser) {
    return this.finance.topUpWallet(dto, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Post('charges')
  @ApiOperation({ summary: 'Retired direct charge endpoint (returns 410 Gone)' })
  charge() {
    return this.finance.retireLegacyCharge();
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('payments')
  @ApiOperation({ summary: 'List Payments' })
  payments(@Query() query: FinanceQueryDto) {
    return this.finance.payments(query.parentId, query.childId, query.page, query.limit, query.from, query.to);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('payments/:id')
  @ApiOperation({ summary: 'Get Payment By ID' })
  @ApiParam({ name: 'id', description: 'Payment UUID' })
  paymentById(@Param('id', ParseUUIDPipe) id: string) {
    return this.finance.paymentById(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Post('payments/:id/refund')
  @ApiOperation({ summary: 'Refund Payment and update family wallet' })
  @ApiParam({ name: 'id', description: 'Payment UUID' })
  refund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RefundDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.finance.refund(id, dto, user);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('transactions')
  @ApiOperation({ summary: 'List Immutable Financial Ledger Transactions' })
  transactions(@Query() query: FinanceQueryDto) {
    return this.finance.transactions(query.parentId, query.childId, query.page, query.limit, query.from, query.to);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('transactions/:id')
  @ApiOperation({ summary: 'Get Single Ledger Transaction' })
  @ApiParam({ name: 'id', description: 'Transaction UUID' })
  transactionById(@Param('id', ParseUUIDPipe) id: string) {
    return this.finance.transactionById(id);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('debtors')
  @ApiOperation({ summary: 'List All Families with Outstanding Debt (once per parent)' })
  debtors(@Query() query: DebtorsQueryDto) {
    return this.finance.allDebtors(query.page, query.limit);
  }

  @Roles(Role.SUPER_ADMIN, Role.ADMIN)
  @Get('debtors/:parentId')
  @ApiOperation({ summary: 'Get Financial State For Specific Parent' })
  @ApiParam({ name: 'parentId', description: 'Parent UUID' })
  debtor(@Param('parentId', ParseUUIDPipe) parentId: string) {
    return this.finance.stateForParent(parentId);
  }

  @Get('children/:childId/balance')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.PARENT)
  @ApiOperation({ summary: 'Get Family Wallet Balance/Debt For Child' })
  @ApiParam({ name: 'childId', description: 'Child UUID' })
  childBalance(@Param('childId', ParseUUIDPipe) childId: string, @CurrentUser() user: RequestUser) {
    return this.finance.stateForChild(childId, user);
  }

  @Get('parents/:parentId/balance')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.PARENT)
  @ApiOperation({ summary: 'Get Balance/Debt For Parent' })
  @ApiParam({ name: 'parentId', description: 'Parent UUID' })
  parentBalance(@Param('parentId', ParseUUIDPipe) parentId: string, @CurrentUser() user: RequestUser) {
    return this.finance.parentBalance(parentId, user);
  }

  @Get('parents/:parentId/financial-summary')
  @Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.PARENT)
  @ApiOperation({ summary: 'Full Financial Summary for Parent' })
  @ApiParam({ name: 'parentId', description: 'Parent UUID' })
  financialSummary(@Param('parentId', ParseUUIDPipe) parentId: string, @CurrentUser() user: RequestUser) {
    return this.finance.financialSummary(parentId, user);
  }
}
