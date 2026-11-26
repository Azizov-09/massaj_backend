import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length, Matches } from 'class-validator';

export class LoginDto {
  @ApiProperty({
    description: 'International E.164 phone number',
  })
  @IsString()
  @Length(7, 32)
  phone!: string;

  @ApiProperty({
    description: 'Account password',
    format: 'password',
  })
  @IsString()
  @Length(1, 128)
  password!: string;
}

export class RefreshDto {
  @ApiPropertyOptional({
    description: 'Cryptographic refresh token string',
  })
  @IsOptional()
  @IsString()
  @Length(20, 4096)
  refreshToken?: string;
}

export class ChangePasswordDto {
  @ApiProperty({
    description: 'Current password for verification',
    format: 'password',
  })
  @IsString()
  @Length(1, 128)
  currentPassword!: string;

  @ApiProperty({
    description: 'New password (min 12 chars, must contain uppercase, lowercase, and digit)',
    format: 'password',
  })
  @IsString()
  @Length(12, 128)
  @Matches(/[a-z]/, { message: 'Password must contain at least one lowercase letter' })
  @Matches(/[A-Z]/, { message: 'Password must contain at least one uppercase letter' })
  @Matches(/\d/, { message: 'Password must contain at least one digit' })
  newPassword!: string;
}

export class UpdateSelfProfileDto {
  @ApiPropertyOptional({ description: 'Updated full name' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Length(2, 160)
  fullName?: string;

  @ApiPropertyOptional({ description: 'Updated Uzbekistan phone number' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Length(7, 32)
  phone?: string;

  @ApiPropertyOptional({
    description: 'Current password; required when changing phone number',
    format: 'password',
  })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  currentPassword?: string;
}
