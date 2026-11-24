import {
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Patch,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { AdminsService } from './admins.service';
import { UpdateAdminDto } from './dto/admin.dto';

@ApiTags('Admins')
@ApiBearerAuth('bearer')
@Roles(Role.SUPER_ADMIN)
@Controller('admins')
export class AdminsController {
  constructor(private readonly admins: AdminsService) {}

  @Patch(':id')
  @ApiOperation({
    deprecated: true,
    summary: 'Update Administrator Profile (Legacy Bridge)',
    description:
      'Legacy compatibility endpoint; frontend ProfilePage yangi PATCH /auth/me ga o‘tgach yopiladi.',
  })
  @ApiParam({ name: 'id', description: 'Admin User UUID' })
  @ApiResponse({ status: 200, description: 'Admin profile updated.' })
  @ApiResponse({ status: 404, description: 'Admin not found.' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAdminDto,
    @CurrentUser() user: RequestUser,
  ) {
    return this.admins.update(id, dto, user.id);
  }
}
