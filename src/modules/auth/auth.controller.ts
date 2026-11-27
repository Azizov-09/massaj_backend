import { Body, Controller, ForbiddenException, Get, HttpCode, Optional, Patch, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AppConfiguration } from '../../config/configuration';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { LoginThrottle } from '../../common/decorators/login-throttle.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { ChangePasswordDto, LoginDto, RefreshDto, UpdateSelfProfileDto } from './dto/login.dto';
import { AuthService } from './auth.service';
import { durationToMilliseconds, normalizeHttpOrigin, trustedFrontendOrigins } from '../../common/utils/http-config.util';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Optional() private readonly config?: ConfigService<AppConfiguration>,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @LoginThrottle()
  @ApiOperation({
    summary: 'User Login',
    description:
      'Authenticates user with phone number and password. Returns short-lived JWT access token and sets HttpOnly refresh cookie.',
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({ status: 200, description: 'Login successful. Returns access token and user profile.' })
  @ApiResponse({ status: 400, description: 'Invalid phone or password format.' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or inactive account.' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (5 requests/minute).' })
  async login(@Body() dto: LoginDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const result = await this.auth.login(dto.phone, dto.password, request.headers['user-agent'], request.ip);
    this.setRefreshCookie(response, result.tokens.refreshToken);
    return {
      accessToken: result.tokens.accessToken,
      user: result.user,
    };
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Refresh Access Token',
    description: 'Exchanges a valid refresh token for a new access token and rotated refresh token.',
  })
  @ApiBody({ type: RefreshDto })
  @ApiResponse({ status: 200, description: 'Token refreshed successfully.' })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or revoked refresh token.' })
  async refresh(@Body() dto: RefreshDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    this.assertTrustedOrigin(request);
    const refreshToken = this.getRefreshToken(dto, request);
    const tokens = await this.auth.refresh(refreshToken, request.headers['user-agent'], request.ip);
    this.setRefreshCookie(response, tokens.refreshToken);
    return { accessToken: tokens.accessToken };
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  @ApiOperation({
    summary: 'User Logout',
    description: 'Revokes the current session and clears the refresh cookie.',
  })
  @ApiBody({ type: RefreshDto })
  @ApiResponse({ status: 204, description: 'Logged out successfully.' })
  async logout(@Body() dto: RefreshDto, @Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    this.assertTrustedOrigin(request);
    const token = this.getOptionalRefreshToken(dto, request);
    if (token) {
      await this.auth.logout(token);
    }
    this.clearRefreshCookie(response);
  }

  @ApiBearerAuth()
  @Post('logout-all')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Logout From All Devices',
    description: 'Increments user token version, invalidating all issued sessions and tokens across all devices.',
  })
  @ApiResponse({ status: 204, description: 'All sessions successfully revoked.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  async logoutAll(@CurrentUser() user: RequestUser, @Res({ passthrough: true }) response: Response): Promise<void> {
    await this.auth.logoutAll(user.id);
    this.clearRefreshCookie(response);
  }

  @ApiBearerAuth()
  @Post('change-password')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change Password',
    description: 'Verifies current password and sets a new complex password, invalidating other sessions.',
  })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({ status: 204, description: 'Password changed successfully.' })
  @ApiResponse({ status: 400, description: 'Weak new password or same password.' })
  @ApiResponse({ status: 401, description: 'Current password incorrect or unauthorized.' })
  async changePassword(@CurrentUser() user: RequestUser, @Body() dto: ChangePasswordDto): Promise<void> {
    await this.auth.changePassword(user.id, dto.currentPassword, dto.newPassword);
  }

  @ApiBearerAuth()
  @Get('me')
  @ApiOperation({
    summary: 'Get Current User Profile',
    description: 'Returns canonical identity and profile fields for the authenticated JWT user.',
  })
  @ApiResponse({ status: 200, description: 'Authenticated user profile.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  me(@CurrentUser() user: RequestUser) {
    return this.auth.getMe(user.id);
  }

  @ApiBearerAuth()
  @Patch('me')
  @ApiOperation({
    summary: 'Update Current User Profile',
    description: 'Updates only fullName and phone for the authenticated JWT user.',
  })
  @ApiBody({ type: UpdateSelfProfileDto })
  @ApiResponse({ status: 200, description: 'Profile updated successfully.' })
  @ApiResponse({ status: 400, description: 'Validation error or non-whitelisted field rejected.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  @ApiResponse({ status: 409, description: 'Phone number already registered.' })
  async updateMe(
    @CurrentUser() user: RequestUser,
    @Body() dto: UpdateSelfProfileDto,
    @Res({ passthrough: true }) response?: Response,
  ) {
    const previousPhone =
      dto.phone !== undefined ? (await this.auth.getMe(user.id))?.phone : undefined;
    const updated = await this.auth.updateMe(user.id, dto);
    if (
      previousPhone !== undefined &&
      updated.phone !== previousPhone &&
      response &&
      typeof response.clearCookie === 'function'
    ) {
      this.clearRefreshCookie(response);
    }
    return updated;
  }

  private cookieSecuritySettings(): {
    httpOnly: true;
    sameSite: 'none' | 'lax' | 'strict';
    secure: boolean;
    path: string;
    domain?: string;
  } {
    const isProd = (this.config?.get('nodeEnv', { infer: true }) ?? process.env.NODE_ENV) === 'production';
    const configuredSecure = this.config?.get('cookies.secure', { infer: true }) ?? process.env.COOKIE_SECURE === 'true';
    const isSecure = isProd || configuredSecure;
    const configuredSameSite =
      this.config?.get('cookies.sameSite', { infer: true }) ??
      (process.env.COOKIE_SAMESITE?.trim().toLowerCase() as 'lax' | 'strict' | 'none' | undefined);
    const sameSite: 'none' | 'lax' | 'strict' =
      configuredSameSite === 'strict'
        ? 'strict'
        : configuredSameSite === 'none' && isSecure
          ? 'none'
          : 'lax';
    const domain = this.config?.get('cookies.domain', { infer: true }) ?? process.env.COOKIE_DOMAIN;
    return {
      httpOnly: true,
      sameSite,
      secure: isSecure,
      path: '/api/v1/auth',
      ...(domain ? { domain } : {}),
    };
  }

  private setRefreshCookie(response: Response, refreshToken: string): void {
    const refreshExpires = this.config?.get('jwt.refreshExpiresIn', { infer: true }) ?? process.env.JWT_REFRESH_EXPIRES_IN ?? '7d';
    response.cookie('refresh_token', refreshToken, {
      ...this.cookieSecuritySettings(),
      maxAge: durationToMilliseconds(refreshExpires),
    });
  }

  private clearRefreshCookie(response: Response): void {
    response.clearCookie('refresh_token', this.cookieSecuritySettings());
  }

  private getOptionalRefreshToken(dto: RefreshDto, request: Request): string | undefined {
    const cookies = request.cookies as Record<string, unknown> | undefined;
    const cookieToken = cookies?.refresh_token;
    return typeof cookieToken === 'string' && cookieToken.length > 0 ? cookieToken : dto.refreshToken;
  }

  private getRefreshToken(dto: RefreshDto, request: Request): string {
    const token = this.getOptionalRefreshToken(dto, request);
    if (!token) throw new UnauthorizedException('Refresh token is required');
    return token;
  }

  private assertTrustedOrigin(request: Request): void {
    const trusted = new Set(trustedFrontendOrigins());
    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      let normalized: string;
      try {
        normalized = normalizeHttpOrigin(originHeader);
      } catch {
        throw new ForbiddenException('Invalid request origin');
      }
      if (!trusted.has(normalized)) {
        throw new ForbiddenException('Untrusted request origin');
      }
      return;
    }

    // Non-browser / mobile clients may omit Origin; if Referer is present, enforce trusted origin on it too.
    const refererHeader = request.headers.referer;
    if (typeof refererHeader === 'string' && refererHeader.trim().length > 0) {
      let normalizedReferer: string;
      try {
        normalizedReferer = normalizeHttpOrigin(refererHeader);
      } catch {
        throw new ForbiddenException('Invalid request referer');
      }
      if (!trusted.has(normalizedReferer)) {
        throw new ForbiddenException('Untrusted request referer');
      }
    }
  }
}
