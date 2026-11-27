import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Role, UserStatus } from '@prisma/client';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { AppConfiguration } from '../../config/configuration';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';

describe('AuthService refresh rotation, atomic lockouts & PATCH /auth/me (AUD-10)', () => {
  const repository = {
    findUserByPhone: jest.fn(),
    findUserById: jest.fn(),
    updateUser: jest.fn(),
    incrementLoginFailure: jest.fn(),
    recordLoginSuccess: jest.fn(),
  };
  const prisma = {
    user: { update: jest.fn() },
    userSession: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    activityLog: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  const jwt = { verifyAsync: jest.fn(), signAsync: jest.fn() };
  const realtime = { disconnectUser: jest.fn(), disconnectSession: jest.fn() };
  const config = {
    getOrThrow: jest.fn((key: string) => {
      const values: Record<string, string> = {
        'jwt.refreshSecret': 'refresh-secret',
        'jwt.accessSecret': 'access-secret',
        'jwt.refreshExpiresIn': '7d',
        'jwt.accessExpiresIn': '15m',
      };
      return values[key];
    }),
  };
  let service: AuthService;
  let validPasswordHash: string;

  const user = {
    id: 'user-1',
    fullName: 'Admin User',
    phone: '+998901234567',
    passwordHash: 'unused',
    role: Role.ADMIN,
    status: UserStatus.ACTIVE,
    tokenVersion: 4,
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    passwordChangedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeAll(async () => {
    validPasswordHash = await argon2.hash('StrongPass123!', { type: argon2.argon2id });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(async (arg: unknown) =>
      typeof arg === 'function' ? arg(prisma) : Promise.all(arg as Promise<unknown>[]),
    );
    service = new AuthService(
      repository as unknown as AuthRepository,
      prisma as unknown as PrismaService,
      jwt as unknown as JwtService,
      config as unknown as ConfigService<AppConfiguration>,
      realtime as never,
    );
  });

  it('atomically claims old session and inserts new hashed session inside ONE transaction using HS256', async () => {
    const refreshToken = 'valid-refresh-token';
    const refreshTokenHash = `sha256:${crypto.createHash('sha256').update(refreshToken).digest('hex')}`;
    jwt.verifyAsync.mockResolvedValue({ sub: user.id, sid: 'old-session', tv: user.tokenVersion });
    prisma.userSession.findUnique.mockResolvedValue({
      id: 'old-session',
      userId: user.id,
      refreshTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user,
    });
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    prisma.userSession.create.mockResolvedValue({ id: 'created' });
    jwt.signAsync.mockResolvedValueOnce('new-refresh-token').mockResolvedValueOnce('new-access-token');

    await expect(service.refresh(refreshToken, 'Jest', '127.0.0.1')).resolves.toEqual({
      refreshToken: 'new-refresh-token',
      accessToken: 'new-access-token',
    });

    expect(jwt.verifyAsync).toHaveBeenCalledWith(refreshToken, {
      secret: 'refresh-secret',
      algorithms: ['HS256'],
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const createdCall = prisma.userSession.create.mock.calls[0]?.[0];
    expect(createdCall?.data.id).toEqual(expect.any(String));
    expect(createdCall?.data.refreshTokenHash).toMatch(/^sha256:/);
    expect(jwt.signAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sub: user.id, sid: createdCall?.data.id, role: Role.ADMIN, tv: 4 }),
      expect.objectContaining({ algorithm: 'HS256' }),
    );
  });

  it('propagates DB creation error without leaving separate committed revoke', async () => {
    const refreshToken = 'valid-refresh-token';
    const refreshTokenHash = `sha256:${crypto.createHash('sha256').update(refreshToken).digest('hex')}`;
    jwt.verifyAsync.mockResolvedValue({ sub: user.id, sid: 'old-session', tv: user.tokenVersion });
    prisma.userSession.findUnique.mockResolvedValue({
      id: 'old-session',
      userId: user.id,
      refreshTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user,
    });
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    jwt.signAsync.mockResolvedValue('signed');
    prisma.userSession.create.mockRejectedValue(new Error('DB write failure'));

    await expect(service.refresh(refreshToken)).rejects.toThrow('DB write failure');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it('rejects an expired refresh session', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: user.id, sid: 'expired-session', tv: user.tokenVersion });
    prisma.userSession.findUnique.mockResolvedValue({
      id: 'expired-session',
      userId: user.id,
      expiresAt: new Date(Date.now() - 1),
      revokedAt: null,
      user,
    });

    await expect(service.refresh('expired-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
  });

  it('treats a revoked refresh token as replay and revokes all user sessions + sockets', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: user.id, sid: 'revoked-session', tv: user.tokenVersion });
    prisma.userSession.findUnique.mockResolvedValue({
      id: 'revoked-session',
      userId: user.id,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: new Date(),
      user,
    });

    await expect(service.refresh('replayed-refresh-token')).rejects.toThrow('Refresh token reuse detected');
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(realtime.disconnectUser).toHaveBeenCalledWith(user.id);
  });

  it('rejects a parallel refresh loser and triggers replay containment outside the rolled-back tx', async () => {
    const refreshToken = 'parallel-refresh-token';
    const refreshTokenHash = `sha256:${crypto.createHash('sha256').update(refreshToken).digest('hex')}`;
    jwt.verifyAsync.mockResolvedValue({ sub: user.id, sid: 'parallel-session', tv: user.tokenVersion });
    prisma.userSession.findUnique.mockResolvedValue({
      id: 'parallel-session',
      userId: user.id,
      refreshTokenHash,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user,
    });
    prisma.userSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.refresh(refreshToken)).rejects.toThrow('Refresh token reuse detected');
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.userSession.create).not.toHaveBeenCalled();
    expect(realtime.disconnectUser).toHaveBeenCalledWith(user.id);
  });

  it('delegates wrong password failure atomically to repository.incrementLoginFailure and never returns secrets', async () => {
    const ownerUser = {
      id: 'owner-user-1',
      fullName: 'Owner Doctor',
      phone: '+998901000001',
      passwordHash: validPasswordHash,
      role: Role.SUPER_ADMIN,
      status: UserStatus.ACTIVE,
      tokenVersion: 3,
      failedLoginCount: 0,
      lockedUntil: null,
      specialist: { id: 'spec-1', status: 'ACTIVE' },
      parent: null,
    };
    repository.findUserByPhone.mockResolvedValue(ownerUser);
    repository.incrementLoginFailure.mockResolvedValue({ failedLoginCount: 1, lockedUntil: null });

    await expect(service.login('901000001', 'WrongPassword123!')).rejects.toThrow(UnauthorizedException);
    expect(repository.incrementLoginFailure).toHaveBeenCalledWith('owner-user-1', expect.any(Date), 5, 900_000);

    repository.recordLoginSuccess.mockResolvedValue(ownerUser);
    prisma.userSession.create.mockResolvedValue({ id: 'session-1' });
    jwt.signAsync.mockResolvedValueOnce('refresh-jwt').mockResolvedValueOnce('access-jwt');

    const result = await service.login('901000001', 'StrongPass123!');
    expect(result.tokens.accessToken).toBe('access-jwt');
    expect(result.user).toEqual({
      id: 'owner-user-1',
      authUserId: 'owner-user-1',
      fullName: 'Owner Doctor',
      phone: '+998901000001',
      role: Role.SUPER_ADMIN,
      status: UserStatus.ACTIVE,
      specialistId: 'spec-1',
      parentId: null,
      specialistLinkCode: null,
    });
    expect(result.user).not.toHaveProperty('passwordHash');
    expect(result.user).not.toHaveProperty('tokenVersion');
    expect(result.user).not.toHaveProperty('refreshTokenHash');
  });

  it('sets specialistId=null and explicit OWNER_SPECIALIST_LINK_REQUIRED without fallback for unlinked owner', async () => {
    const unlinkedOwner = {
      id: 'owner-user-2',
      fullName: 'Unlinked Admin',
      phone: '+998901000002',
      passwordHash: validPasswordHash,
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      tokenVersion: 0,
      failedLoginCount: 0,
      lockedUntil: null,
      specialist: null,
      parent: null,
    };
    repository.findUserByPhone.mockResolvedValue(unlinkedOwner);
    repository.recordLoginSuccess.mockResolvedValue(unlinkedOwner);
    prisma.userSession.create.mockResolvedValue({ id: 'session-2' });
    jwt.signAsync.mockResolvedValueOnce('refresh-jwt').mockResolvedValueOnce('access-jwt');

    const result = await service.login('+998901000002', 'StrongPass123!');
    expect(result.user.specialistId).toBeNull();
    expect(result.user.specialistLinkCode).toBe('OWNER_SPECIALIST_LINK_REQUIRED');
  });

  it('allows PARENT to retrieve own canonical profile via getMe', async () => {
    repository.findUserById.mockResolvedValue({
      id: 'parent-user-1',
      fullName: 'Malika Aliyeva',
      phone: '+998903000001',
      passwordHash: '$argon2id$hidden',
      role: Role.PARENT,
      status: UserStatus.ACTIVE,
      tokenVersion: 1,
      specialist: null,
      parent: { id: 'parent-profile-1' },
    });

    const profile = await service.getMe('parent-user-1');

    expect(profile).toEqual({
      id: 'parent-user-1',
      authUserId: 'parent-user-1',
      fullName: 'Malika Aliyeva',
      phone: '+998903000001',
      role: Role.PARENT,
      status: UserStatus.ACTIVE,
      specialistId: null,
      parentId: 'parent-profile-1',
      specialistLinkCode: null,
    });
    expect(profile).not.toHaveProperty('passwordHash');
    expect(profile).not.toHaveProperty('tokenVersion');
  });

  it('allows fullName-only self-profile update without currentPassword and without bumping tokenVersion', async () => {
    const existingParent = {
      id: 'parent-user-1',
      fullName: 'Old Name',
      phone: '+998903000001',
      passwordHash: validPasswordHash,
      role: Role.PARENT,
      status: UserStatus.ACTIVE,
      specialist: null,
      parent: { id: 'parent-profile-1' },
    };
    repository.findUserById.mockResolvedValue(existingParent);
    prisma.user.update.mockResolvedValue({ ...existingParent, fullName: 'New Name' });

    const updated = await service.updateMe('parent-user-1', { fullName: '  New Name  ' });
    expect(updated.fullName).toBe('New Name');
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { fullName: 'New Name' },
      }),
    );
    expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it('requires valid currentPassword when changing phone in PATCH /auth/me, bumps tokenVersion, and closes other sessions', async () => {
    const existingUser = {
      id: 'spec-user-1',
      fullName: 'Dr. Ali',
      phone: '+998901112233',
      passwordHash: validPasswordHash,
      role: Role.SPECIALIST,
      status: UserStatus.ACTIVE,
      specialist: { id: 'spec-1', status: 'ACTIVE' },
      parent: null,
    };
    repository.findUserById.mockResolvedValue(existingUser);

    await expect(service.updateMe('spec-user-1', { phone: '90 300 00 99' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.updateMe('spec-user-1', { phone: '90 300 00 99', currentPassword: 'WrongPassword!' }),
    ).rejects.toThrow(UnauthorizedException);
    expect(prisma.user.update).not.toHaveBeenCalled();

    prisma.user.update.mockResolvedValue({ ...existingUser, phone: '+998903000099' });
    const result = await service.updateMe(
      'spec-user-1',
      { fullName: 'New Name', phone: '90 300 00 99', currentPassword: 'StrongPass123!' },
    );
    expect(result.phone).toBe('+998903000099');
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          fullName: 'New Name',
          phone: '+998903000099',
          tokenVersion: { increment: 1 },
        }),
      }),
    );
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'spec-user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('spec-user-1');
  });

  it('throws 409 ConflictException on duplicate phone and 400 BadRequestException on invalid phone', async () => {
    repository.findUserById.mockResolvedValue({
      id: 'user-1',
      fullName: 'Admin',
      phone: '+998901000001',
      passwordHash: validPasswordHash,
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      specialist: null,
      parent: null,
    });

    await expect(service.updateMe('user-1', { phone: '12345' })).rejects.toThrow(BadRequestException);

    prisma.user.update.mockRejectedValue({ code: 'P2002' });
    await expect(
      service.updateMe('user-1', { phone: '+998901000002', currentPassword: 'StrongPass123!' }),
    ).rejects.toThrow(ConflictException);
  });

  it('disconnects realtime session on logout and disconnects entire user on logoutAll / changePassword', async () => {
    jwt.verifyAsync.mockResolvedValue({ sub: 'user-1', sid: 'sess-99', role: Role.ADMIN, tv: 1 });
    prisma.user.update.mockResolvedValue(user);
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });

    await service.logout('refresh-token-value');
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { id: 'sess-99', userId: 'user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectSession).toHaveBeenCalledWith('sess-99');

    await service.logoutAll('user-1');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('user-1');

    jest.clearAllMocks();
    prisma.user.update.mockResolvedValue(user);
    prisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    repository.findUserById.mockResolvedValue({
      ...user,
      passwordHash: validPasswordHash,
    });
    await service.changePassword('user-1', 'StrongPass123!', 'NewStrongPass456!');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('user-1');
  });
});
