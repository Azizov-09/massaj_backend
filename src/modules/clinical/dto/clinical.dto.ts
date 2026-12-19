import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AttendanceStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { transformNumberInput } from '../../../common/utils/number-input.util';
import { IsDateString, IsEnum, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min, ValidateIf } from 'class-validator';

export class CreateAttendanceDto {
  @ApiPropertyOptional({ description: 'Appointment UUID; one attendance record is allowed per appointment' })
  @IsOptional()
  @IsUUID()
  appointmentId?: string;

  @ApiProperty({ description: 'Target child UUID' })
  @IsUUID()
  childId!: string;

  @ApiPropertyOptional({ description: 'Optional specialist UUID' })
  @IsOptional()
  @IsUUID()
  specialistId?: string;

  @ApiProperty({ enum: AttendanceStatus, description: 'Attendance outcome' })
  @IsEnum(AttendanceStatus)
  status!: AttendanceStatus;

  @ApiPropertyOptional({ description: 'Optional attendance note (e.g. arrived 10 mins late)' })
  @IsOptional()
  @IsString()
  @Length(1, 1000)
  note?: string;

  @ApiPropertyOptional({ description: 'Optional date of attendance (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
  date?: string;
}

export class UpdateAttendanceDto {
  @ApiProperty({ enum: AttendanceStatus, description: 'Updated attendance outcome' })
  @IsEnum(AttendanceStatus)
  status!: AttendanceStatus;

  @ApiPropertyOptional({ description: 'Updated attendance note' })
  @IsOptional()
  @IsString()
  @Length(1, 1000)
  note?: string;
}

export class CreateAssessmentDto {
  @ApiProperty({ description: 'Target child UUID' })
  @IsUUID()
  childId!: string;

  @ApiPropertyOptional({ description: 'Assessing specialist UUID' })
  @IsOptional()
  @IsUUID()
  specialistId?: string;

  @ApiPropertyOptional({ description: 'Movement / motor evaluation notes' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  movement?: string;

  @ApiPropertyOptional({ description: 'Coordination evaluation notes' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  coordination?: string;

  @ApiPropertyOptional({ description: 'Flexibility / joint range of motion' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  flexibility?: string;

  @ApiPropertyOptional({ description: 'Physical tolerance during session' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  activityTolerance?: string;

  @ApiPropertyOptional({ description: 'Child behavioral response to session' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  sessionResponse?: string;

  @ApiPropertyOptional({ description: 'Movement score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  movementScore?: number | null;

  @ApiPropertyOptional({ description: 'Coordination score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  coordinationScore?: number | null;

  @ApiPropertyOptional({ description: 'Flexibility score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  flexibilityScore?: number | null;

  @ApiPropertyOptional({ description: 'Activity tolerance score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  activityToleranceScore?: number | null;

  @ApiPropertyOptional({ description: 'Session response score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  sessionResponseScore?: number | null;

  @ApiProperty({ description: 'Comprehensive professional clinical observation' })
  @IsString()
  @Length(1, 5000)
  professionalObservation!: string;

  @ApiPropertyOptional({ description: 'When the assessment was performed (ISO 8601); cannot be in the future' })
  @IsOptional()
  @IsDateString({ strict: true })
  assessedAt?: string;
}

export class UpdateAssessmentDto {
  @ApiPropertyOptional({ description: 'Movement / motor evaluation notes' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  movement?: string;

  @ApiPropertyOptional({ description: 'Coordination evaluation notes' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  coordination?: string;

  @ApiPropertyOptional({ description: 'Flexibility / joint range of motion' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  flexibility?: string;

  @ApiPropertyOptional({ description: 'Physical tolerance during session' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  activityTolerance?: string;

  @ApiPropertyOptional({ description: 'Child behavioral response to session' })
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  sessionResponse?: string;

  @ApiPropertyOptional({ description: 'Movement score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  movementScore?: number | null;

  @ApiPropertyOptional({ description: 'Coordination score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  coordinationScore?: number | null;

  @ApiPropertyOptional({ description: 'Flexibility score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  flexibilityScore?: number | null;

  @ApiPropertyOptional({ description: 'Activity tolerance score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  activityToleranceScore?: number | null;

  @ApiPropertyOptional({ description: 'Session response score (1..5, nullable)', nullable: true, minimum: 1, maximum: 5 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(5)
  sessionResponseScore?: number | null;

  @ApiPropertyOptional({ description: 'Comprehensive professional clinical observation' })
  @IsOptional()
  @IsString()
  @Length(1, 5000)
  professionalObservation?: string;
}

export class CreateProgressDto {
  @ApiProperty({ description: 'Target child UUID' })
  @IsUUID()
  childId!: string;

  @ApiPropertyOptional({ description: 'Authoring specialist UUID' })
  @IsOptional()
  @IsUUID()
  specialistId?: string;

  @ApiProperty({ description: 'Progress milestone title' })
  @IsString()
  @Length(1, 200)
  title!: string;

  @ApiProperty({ description: 'Detailed developmental progress description' })
  @IsString()
  @Length(1, 5000)
  description!: string;

  @ApiPropertyOptional({ description: 'When the clinical progress occurred (ISO 8601); cannot be in the future' })
  @IsOptional()
  @IsDateString({ strict: true })
  occurredAt?: string;
}

export class UpdateProgressDto {
  @ApiPropertyOptional({ description: 'Progress milestone title' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  title?: string;

  @ApiPropertyOptional({ description: 'Detailed developmental progress description' })
  @IsOptional()
  @IsString()
  @Length(1, 5000)
  description?: string;

  @ApiPropertyOptional({ description: 'When the clinical progress occurred (ISO 8601); cannot be in the future' })
  @IsOptional()
  @IsDateString({ strict: true })
  occurredAt?: string;
}

export class ClinicalListQueryDto {
  @ApiPropertyOptional({ description: 'Filter by child UUID' })
  @IsOptional()
  @IsUUID()
  childId?: string;

  @ApiPropertyOptional({ description: 'Filter by specialist UUID' })
  @IsOptional()
  @IsUUID()
  specialistId?: string;

  @ApiPropertyOptional({ description: 'Start of clinical date range (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @ApiPropertyOptional({ description: 'End of clinical date range (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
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

export class AttendanceListQueryDto extends ClinicalListQueryDto {
  @ApiPropertyOptional({ description: 'Filter by appointment UUID' })
  @IsOptional()
  @IsUUID()
  appointmentId?: string;

  @ApiPropertyOptional({ enum: AttendanceStatus, description: 'Filter by attendance outcome' })
  @IsOptional()
  @IsEnum(AttendanceStatus)
  status?: AttendanceStatus;
}

export class ChildClinicalHistoryQueryDto {
  @ApiPropertyOptional({ description: 'Start of clinical date range (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
  from?: string;

  @ApiPropertyOptional({ description: 'End of clinical date range (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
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
