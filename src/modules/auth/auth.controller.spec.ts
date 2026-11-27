import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { LOGIN_THROTTLE_KEY } from '../../common/decorators/login-throttle.decorator';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { UpdateSelfProfileDto } from './dto/login.dto';

describe('AuthController Rate Limiting & Auth Unit Tests', () => {
  let controller: AuthController;
  let mockAuthService: any;

  beforeEach(() => {
    mockAuthService = {
      login: jest.fn(),
      refresh: jest.fn(),
      logout: jest.fn(),
      logoutAll: jest.fn(),
      changePassword: jest.fn(),
      getMe: jest.fn(),
      updateMe: jest.fn(),
    };
    controller = new AuthController(mockAuthService as unknown as AuthService);
  });

  it('marks login endpoint with @LoginThrottle() for centralized ConfigService rate limiting', () => {
    const enabled = Reflect.getMetadata(LOGIN_THROTTLE_KEY, AuthController.prototype.login);
    expect(enabled).toBe(true);
  });

  it('login delegates to AuthService and sets cookie', async () => {
    mockAuthService.login.mockResolvedValue({
      tokens: { accessToken: 'access-123', refreshToken: 'refresh-456' },
      user: { id: 'u1', phone: '+998901234567' },
    });

    const mockReq: any = { headers: { 'user-agent': 'Jest-Agent' }, ip: '127.0.0.1' };
    const mockRes: any = { cookie: jest.fn() };

    const result = await controller.login(
      { phone: '+998901234567', password: 'Password123!' },
      mockReq,
      mockRes,
    );

    expect(result).toEqual({
      accessToken: 'access-123',
      user: { id: 'u1', phone: '+998901234567' },
    });
    expect(mockRes.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'refresh-456',
      expect.objectContaining({ httpOnly: true, path: '/api/v1/auth' }),
    );
  });

  it('rotates a cookie refresh token without exposing it in the JSON response', async () => {
    mockAuthService.refresh.mockResolvedValue({
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
    });
    const mockReq: any = {
      headers: { origin: 'http://localhost:5173', 'user-agent': 'Jest-Agent' },
      cookies: { refresh_token: 'cookie-refresh-token' },
      ip: '127.0.0.1',
    };
    const mockRes: any = { cookie: jest.fn() };

    const result = await controller.refresh({}, mockReq, mockRes);

    expect(mockAuthService.refresh).toHaveBeenCalledWith(
      'cookie-refresh-token',
      'Jest-Agent',
      '127.0.0.1',
    );
    expect(result).toEqual({ accessToken: 'rotated-access' });
    expect(result).not.toHaveProperty('refreshToken');
    expect(mockRes.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'rotated-refresh',
      expect.objectContaining({ httpOnly: true }),
    );
  });

  it('rejects refresh requests from an untrusted Origin or untrusted Referer header', async () => {
    const badOriginReq: any = {
      headers: { origin: 'https://attacker.example' },
      cookies: { refresh_token: 'cookie-refresh-token' },
    };
    const badRefererReq: any = {
      headers: { referer: 'https://evil.example/phish.html' },
      cookies: { refresh_token: 'cookie-refresh-token' },
    };
    const mockRes: any = { cookie: jest.fn() };

    await expect(controller.refresh({}, badOriginReq, mockRes)).rejects.toThrow(ForbiddenException);
    await expect(controller.refresh({}, badRefererReq, mockRes)).rejects.toThrow(ForbiddenException);
    expect(mockAuthService.refresh).not.toHaveBeenCalled();
  });

  it('defaults sameSite=lax even when COOKIE_SECURE=true or production unless COOKIE_SAMESITE is configured', async () => {
    const prodConfig = {
      get: jest.fn((key: string) => {
        if (key === 'nodeEnv') return 'production';
        if (key === 'cookies.secure') return true;
        if (key === 'cookies.sameSite') return 'lax';
        if (key === 'cookies.domain') return undefined;
        if (key === 'jwt.refreshExpiresIn') return '7d';
        return undefined;
      }),
    } as unknown as ConfigService<any>;
    const prodController = new AuthController(mockAuthService as unknown as AuthService, prodConfig);
    mockAuthService.login.mockResolvedValue({
      tokens: { accessToken: 'a1', refreshToken: 'r1' },
      user: { id: 'u1', phone: '+998901234567' },
    });
    const mockRes: any = { cookie: jest.fn() };
    await prodController.login(
      { phone: '+998901234567', password: 'Password123!' },
      { headers: {}, ip: '127.0.0.1' } as any,
      mockRes,
    );
    expect(mockRes.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'r1',
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/api/v1/auth',
      }),
    );
  });

  it('sets sameSite=none only when COOKIE_SECURE=true and coerces insecure none safely to lax', async () => {
    const crossSiteConfig = {
      get: jest.fn((key: string) => {
        if (key === 'nodeEnv') return 'production';
        if (key === 'cookies.secure') return true;
        if (key === 'cookies.sameSite') return 'none';
        if (key === 'jwt.refreshExpiresIn') return '7d';
        return undefined;
      }),
    } as unknown as ConfigService<any>;
    const crossSiteController = new AuthController(mockAuthService as unknown as AuthService, crossSiteConfig);
    mockAuthService.login.mockResolvedValue({
      tokens: { accessToken: 'a1', refreshToken: 'r1' },
      user: { id: 'u1', phone: '+998901234567' },
    });
    const crossSiteRes: any = { cookie: jest.fn() };
    await crossSiteController.login(
      { phone: '+998901234567', password: 'Password123!' },
      { headers: {}, ip: '127.0.0.1' } as any,
      crossSiteRes,
    );
    expect(crossSiteRes.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'r1',
      expect.objectContaining({ secure: true, sameSite: 'none' }),
    );

    const insecureConfig = {
      get: jest.fn((key: string) => {
        if (key === 'nodeEnv') return 'development';
        if (key === 'cookies.secure') return false;
        if (key === 'cookies.sameSite') return 'none';
        if (key === 'jwt.refreshExpiresIn') return '7d';
        return undefined;
      }),
    } as unknown as ConfigService<any>;
    const insecureController = new AuthController(mockAuthService as unknown as AuthService, insecureConfig);
    const insecureRes: any = { cookie: jest.fn() };
    await insecureController.login(
      { phone: '+998901234567', password: 'Password123!' },
      { headers: {}, ip: '127.0.0.1' } as any,
      insecureRes,
    );
    expect(insecureRes.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'r1',
      expect.objectContaining({ secure: false, sameSite: 'lax' }),
    );
  });

  it('revokes the refresh session and clears its cookie on logout, including idempotent cookie-less logout', async () => {
    const mockReq: any = {
      headers: { origin: 'http://localhost:5173' },
      cookies: { refresh_token: 'cookie-refresh-token' },
    };
    const mockRes: any = { clearCookie: jest.fn() };

    await controller.logout({}, mockReq, mockRes);

    expect(mockAuthService.logout).toHaveBeenCalledWith('cookie-refresh-token');
    expect(mockRes.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.objectContaining({ httpOnly: true, path: '/api/v1/auth' }),
    );

    jest.clearAllMocks();
    await controller.logout({}, { headers: { origin: 'http://localhost:5173' }, cookies: {} } as any, mockRes);
    expect(mockAuthService.logout).not.toHaveBeenCalled();
    expect(mockRes.clearCookie).toHaveBeenCalledTimes(1);
  });

  it('getMe and updateMe scope operations strictly to the JWT authenticated user and clear cookie on phone change', async () => {
    const jwtUser = { id: 'jwt-parent-user', sessionId: 'sess-1', role: Role.PARENT, tokenVersion: 0 };
    mockAuthService.getMe
      .mockResolvedValueOnce({ authUserId: 'jwt-parent-user', parentId: 'parent-1', phone: '+998901112233' })
      .mockResolvedValueOnce({ authUserId: 'jwt-parent-user', parentId: 'parent-1', phone: '+998901112233' });
    mockAuthService.updateMe
      .mockResolvedValueOnce({ authUserId: 'jwt-parent-user', fullName: 'Updated', phone: '+998901112233' })
      .mockResolvedValueOnce({ authUserId: 'jwt-parent-user', fullName: 'Updated', phone: '+998909998877' });

    await expect(controller.me(jwtUser)).resolves.toEqual({
      authUserId: 'jwt-parent-user',
      parentId: 'parent-1',
      phone: '+998901112233',
    });
    expect(mockAuthService.getMe).toHaveBeenCalledWith('jwt-parent-user');

    const res: any = { clearCookie: jest.fn() };
    await expect(controller.updateMe(jwtUser, { fullName: 'Updated' }, res)).resolves.toEqual({
      authUserId: 'jwt-parent-user',
      fullName: 'Updated',
      phone: '+998901112233',
    });
    expect(res.clearCookie).not.toHaveBeenCalled();

    await expect(
      controller.updateMe(
        jwtUser,
        { phone: '+998909998877', currentPassword: 'StrongPassword123!' },
        res,
      ),
    ).resolves.toEqual({
      authUserId: 'jwt-parent-user',
      fullName: 'Updated',
      phone: '+998909998877',
    });
    expect(res.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.objectContaining({ httpOnly: true, path: '/api/v1/auth' }),
    );
  });

  it.each([
    ['role', { fullName: 'Hacker', role: 'SUPER_ADMIN' }],
    ['status', { fullName: 'Hacker', status: 'BLOCKED' }],
    ['tokenVersion', { tokenVersion: 999 }],
    ['passwordHash', { passwordHash: 'fake-hash' }],
    ['id', { id: '11111111-1111-4111-8111-111111111111', fullName: 'Victim' }],
  ])('rejects mass assignment field %s on UpdateSelfProfileDto via ValidationPipe', async (_field, payload) => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    });

    await expect(
      pipe.transform(payload, { type: 'body', metatype: UpdateSelfProfileDto }),
    ).rejects.toThrow(BadRequestException);
  });
});
