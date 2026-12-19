import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ServiceStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Length, Max, Min, ValidateIf } from 'class-validator';
import { transformNumberInput } from '../../../common/utils/number-input.util';

const emptyStringToNull = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() || null : value;

export class CreateServiceDto {
  @ApiProperty({ description: 'Service catalog item name' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 160)
  name!: string;

  @ApiPropertyOptional({ description: 'Detailed clinical service description and protocol', nullable: true })
  @Transform(emptyStringToNull)
  @IsOptional()
  @IsString()
  @Length(1, 5000)
  description?: string | null;

  @ApiProperty({ description: 'Duration in minutes' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(480)
  durationMinutes!: number;

  @ApiProperty({ description: 'Positive whole price in UZS; do not multiply by 100' })
  @Transform(transformNumberInput)
  @IsInt()
  @Min(0)
  @Max(2_000_000_000)
  price!: number;
}

export class UpdateServiceDto {
  @ApiPropertyOptional({ description: 'Service catalog item name' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Length(2, 160)
  name?: string;

  @ApiPropertyOptional({ description: 'Detailed clinical service description', nullable: true })
  @Transform(emptyStringToNull)
  @IsOptional()
  @IsString()
  @Length(1, 5000)
  description?: string | null;

  @ApiPropertyOptional({ description: 'Duration in minutes' })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(1)
  @Max(480)
  durationMinutes?: number;

  @ApiPropertyOptional({ description: 'Positive whole price in UZS; do not multiply by 100' })
  @ValidateIf((_, value) => value !== undefined)
  @Transform(transformNumberInput)
  @IsInt()
  @Min(0)
  @Max(2_000_000_000)
  price?: number;
}

export class ServiceQueryDto {
  @ApiPropertyOptional({ enum: ServiceStatus, description: 'Filter by service active status' })
  @IsOptional()
  @IsEnum(ServiceStatus)
  status?: ServiceStatus;
}
