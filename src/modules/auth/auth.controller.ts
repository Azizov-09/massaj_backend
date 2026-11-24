import { Body, Controller, ForbiddenException, Get, HttpCode, Patch, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequestUser } from '../../common/types/request-user.type';
import { ChangePasswordDto, LoginDto, RefreshDto, UpdateSelfProfileDto } from './dto/login.dto';
import { AuthService } from './auth.service';
import { durationToMilliseconds, trustedFrontendOrigins } from '../../common/utils/http-config.util';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @Throttle({
    default: {
      limit: Number(process.env.LOGIN_THROTTLE_LIMIT ?? 5),
      ttl: Number(process.env.LOGIN_THROTTLE_TTL ?? 60_000),
    },
  })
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

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(204)
  @ApiOperation({
    summary: 'User Logout',
    description: 'Revokes the current session and clears the refresh cookie.',
  })
  @ApiBody({ type: RefreshDto })
  @ApiResponse({ status: 204, description: 'Logged out successfully.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  async logout(@Body() dto: RefreshDto, @Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    this.assertTrustedOrigin(request);
    await this.auth.logout(this.getRefreshToken(dto, request));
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
  updateMe(@CurrentUser() user: RequestUser, @Body() dto: UpdateSelfProfileDto) {
    return this.auth.updateMe(user.id, dto);
  }

  private setRefreshCookie(response: Response, refreshToken: string): void {
    // Cross-origin (vercel.app → VPS): sameSite='none' + secure=true required.
    // localhost dev: sameSite='lax', secure=false is sufficient.
    const isSecure = process.env.COOKIE_SECURE === 'true';
    response.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      sameSite: isSecure ? 'none' : 'lax',
      secure: isSecure,
      maxAge: durationToMilliseconds(process.env.JWT_REFRESH_EXPIRES_IN ?? '7d'),
      path: '/api/v1/auth',
      ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
    });
  }

  private clearRefreshCookie(response: Response): void {
    const isSecure = process.env.COOKIE_SECURE === 'true';
    response.clearCookie('refresh_token', {
      httpOnly: true,
      sameSite: isSecure ? 'none' : 'lax',
      secure: isSecure,
      path: '/api/v1/auth',
      ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
    });
  }

  private getRefreshToken(dto: RefreshDto, request: Request): string {
    const cookies = request.cookies as Record<string, unknown> | undefined;
    const cookieToken = cookies?.refresh_token;
    const token = typeof cookieToken === 'string' ? cookieToken : dto.refreshToken;
    if (!token) throw new UnauthorizedException('Refresh token is required');
    return token;
  }

  private assertTrustedOrigin(request: Request): void {
    const origin = request.headers.origin;
    if (!origin) return;
    const trusted = new Set(trustedFrontendOrigins());
    if (!trusted.has(origin)) throw new ForbiddenException('Untrusted request origin');
  }
}
