import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { transformNumberInput } from '../../../common/utils/number-input.util';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

export class CreateServiceAssignmentDto {
  @ApiProperty({ description: 'Child UUID' })
  @IsUUID()
  childId!: string;

  @ApiProperty({ description: 'Service catalog UUID' })
  @IsUUID()
  serviceId!: string;

  @ApiProperty({ description: 'Total number of sessions (positive integer up to MAX_ASSIGNMENT_SESSIONS)' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  totalSessions!: number;

  @ApiProperty({ description: 'Course start calendar date in YYYY-MM-DD', example: '2026-12-01' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "startDate YYYY-MM-DD formatida bo'lishi kerak" })
  startDate!: string;

  @ApiProperty({
    description: 'JS weekday numbers 0..6 (0=Sunday, 6=Saturday), non-empty, no duplicates',
    example: [1, 3, 5],
    type: [Number],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  workingDays!: number[];

  @ApiPropertyOptional({
    description: 'Optional local start time HH:mm or null for untimed daily reservations',
    nullable: true,
    example: '10:00',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "startTime HH:mm formatida bo'lishi kerak" })
  startTime?: string | null;

  @ApiProperty({ description: 'Client idempotency key (8..255 chars)' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}

export class ExtendServiceAssignmentDto {
  @ApiProperty({ description: 'Additional positive integer sessions to append' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  additionalSessions!: number;

  @ApiProperty({ description: 'Client idempotency key (8..255 chars)' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}
