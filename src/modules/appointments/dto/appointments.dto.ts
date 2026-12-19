import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AppointmentStatus, AttendanceStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { transformNumberInput } from '../../../common/utils/number-input.util';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class CreateAppointmentDto {
  @ApiProperty({ description: 'Child UUID' })
  @IsUUID()
  childId!: string;

  @ApiProperty({ description: 'ServiceAssignment UUID' })
  @IsUUID()
  assignmentId!: string;

  @ApiProperty({ description: 'Appointment calendar date (YYYY-MM-DD in clinic timezone)' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "Sana YYYY-MM-DD formatida bo'lishi kerak" })
  date!: string;

  @ApiPropertyOptional({
    description: 'Local start time (HH:mm) or null for an unscheduled daily slot',
    nullable: true,
    example: '10:30',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "Vaqt HH:mm formatida bo'lishi kerak" })
  startTime?: string | null;

  @ApiPropertyOptional({ description: 'Original appointment UUID being replaced/rescheduled' })
  @IsOptional()
  @IsUUID()
  rescheduledFrom?: string;

  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @Length(1, 1000)
  notes?: string;

  @ApiProperty({ description: 'Client idempotency key (8..255 chars)' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}

export class UpdateAppointmentStatusDto {
  @ApiProperty({ enum: AppointmentStatus })
  @IsEnum(AppointmentStatus)
  status!: AppointmentStatus;
}

export class CommitAttendanceDto {
  @ApiProperty({ enum: [AttendanceStatus.PRESENT, AttendanceStatus.ABSENT] })
  @IsIn([AttendanceStatus.PRESENT, AttendanceStatus.ABSENT], {
    message: "Davomat holati faqat PRESENT yoki ABSENT bo'lishi mumkin",
  })
  status!: 'PRESENT' | 'ABSENT';

  @ApiPropertyOptional({ description: 'Optional note', nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(1000)
  note?: string | null;

  @ApiProperty({ description: 'Optimistic lock appointment.version' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(0)
  expectedVersion!: number;

  @ApiProperty({ description: 'Client idempotency key (8..255 chars)' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}

export class AppointmentQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  childId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  assignmentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  specialistId?: string;

  @ApiPropertyOptional({ enum: AppointmentStatus })
  @IsOptional()
  @IsEnum(AppointmentStatus)
  status?: AppointmentStatus;

  @ApiPropertyOptional({ description: 'Start date (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  from?: string;

  @ApiPropertyOptional({ description: 'End date (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  to?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}
