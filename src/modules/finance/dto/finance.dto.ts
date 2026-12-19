import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { transformNumberInput } from '../../../common/utils/number-input.util';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class TopUpWalletDto {
  @ApiProperty({ description: 'Parent profile UUID' })
  @IsUUID()
  parentId!: string;

  @ApiProperty({ description: 'Positive whole amount in UZS (1..2,000,000,000)' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  amount!: number;

  @ApiProperty({ enum: PaymentMethod, description: 'Payment method' })
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  @ApiPropertyOptional({ description: 'Optional memo', nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(1000)
  note?: string | null;

  @ApiPropertyOptional({ description: 'Timestamp when payment was received (ISO 8601)' })
  @IsOptional()
  @IsDateString({ strict: true })
  paidAt?: string;

  @ApiProperty({ description: 'Client-generated idempotency key (8..255 chars)' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}

export class RecordPaymentDto extends TopUpWalletDto {
  @ApiPropertyOptional({
    description: 'Optional legacy child UUID (ignored/nullable for family-level wallet deposits)',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  childId?: string | null;
}

export class RefundDto {
  @ApiProperty({ description: 'Positive whole refund amount in UZS (1..2,000,000,000)' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  amount!: number;

  @ApiPropertyOptional({ description: 'Reason or note for refund', nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(1000)
  note?: string | null;

  @ApiProperty({ description: 'Client-generated unique idempotency key for this refund request' })
  @IsString()
  @Length(8, 255)
  idempotencyKey!: string;
}

export class FinanceQueryDto {
  @ApiPropertyOptional({ description: 'Filter by parent UUID' })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({ description: 'Filter by child UUID' })
  @IsOptional()
  @IsUUID()
  childId?: string;

  @ApiPropertyOptional({ description: 'Start date filter (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  from?: string;

  @ApiPropertyOptional({ description: 'End date filter (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  to?: string;

  @ApiPropertyOptional({ description: 'Page number', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ description: 'Items per page', default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}

export class ParentTransactionsQueryDto {
  @ApiPropertyOptional({ description: 'Start date filter (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  from?: string;

  @ApiPropertyOptional({ description: 'End date filter (YYYY-MM-DD or ISO 8601)' })
  @IsOptional()
  @IsString()
  @Length(10, 40)
  to?: string;

  @ApiPropertyOptional({ description: 'Page number', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ description: 'Items per page', default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}

export class DebtorsQueryDto {
  @ApiPropertyOptional({ description: 'Page number', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ description: 'Items per page', default: 50, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}
