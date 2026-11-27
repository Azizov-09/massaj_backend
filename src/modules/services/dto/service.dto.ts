import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ServiceStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';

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
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(480)
  durationMinutes!: number;

  @ApiProperty({ description: 'Positive whole price in UZS; do not multiply by 100' })
  @Type(() => Number)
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
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(480)
  durationMinutes?: number;

  @ApiPropertyOptional({ description: 'Positive whole price in UZS; do not multiply by 100' })
  @IsOptional()
  @Type(() => Number)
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
