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

describe('AuthService refresh rotation', () => {
  const repository = {
    findUserByPhone: jest.fn(),
    findUserById: jest.fn(),
    updateUser: jest.fn(),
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
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const jwt = { verifyAsync: jest.fn(), signAsync: jest.fn() };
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

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(async (arg: unknown) =>
      typeof arg === 'function' ? arg(prisma) : Promise.resolve([]),
    );
    service = new AuthService(
      repository as unknown as AuthRepository,
      prisma as unknown as PrismaService,
      jwt as unknown as JwtService,
      config as unknown as ConfigService<AppConfiguration>,
    );
  });

  it('atomically claims the old session and binds the new access token to the rotated session', async () => {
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
    prisma.userSession.create.mockResolvedValue({ id: 'new-session' });
    prisma.userSession.update.mockResolvedValue({});
    jwt.signAsync.mockResolvedValueOnce('new-refresh-token').mockResolvedValueOnce('new-access-token');

    await expect(service.refresh(refreshToken, 'Jest', '127.0.0.1')).resolves.toEqual({
      refreshToken: 'new-refresh-token',
      accessToken: 'new-access-token',
    });
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'old-session', revokedAt: null }),
    }));
    expect(jwt.signAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sub: user.id, sid: 'new-session', role: Role.ADMIN, tv: 4 }),
      expect.any(Object),
    );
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

  it('treats a revoked refresh token as replay and revokes all user sessions', async () => {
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
  });

  it('rejects a parallel refresh loser and triggers replay containment', async () => {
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
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.userSession.create).not.toHaveBeenCalled();
  });
});

describe('AuthService canonical identity & self-profile', () => {
  const repository = {
    findUserByPhone: jest.fn(),
    findUserById: jest.fn(),
    updateUser: jest.fn(),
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
    );
  });

  it('returns canonical authUserId, specialistId, parentId and strips passwordHash/session hashes on login', async () => {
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
    repository.updateUser.mockResolvedValue(ownerUser);
    prisma.userSession.create.mockResolvedValue({ id: 'session-1' });
    prisma.userSession.update.mockResolvedValue({});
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
    repository.updateUser.mockResolvedValue(unlinkedOwner);
    prisma.userSession.create.mockResolvedValue({ id: 'session-2' });
    prisma.userSession.update.mockResolvedValue({});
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

  it('normalizes Uzbek phone and updates only fullName and phone scoped strictly to JWT userId', async () => {
    const existingParent = {
      id: 'parent-user-1',
      fullName: 'Old Name',
      phone: '+998903000001',
      role: Role.PARENT,
      status: UserStatus.ACTIVE,
      specialist: null,
      parent: { id: 'parent-profile-1' },
    };
    repository.findUserById.mockResolvedValue(existingParent);
    prisma.user.update.mockResolvedValue({
      ...existingParent,
      fullName: 'New Name',
      phone: '+998903000099',
    });

    const updated = await service.updateMe('parent-user-1', {
      fullName: '  New Name  ',
      phone: '90 300 00 99',
    });

    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'parent-user-1' },
      data: { fullName: 'New Name', phone: '+998903000099' },
      include: {
        specialist: { select: { id: true, status: true } },
        parent: { select: { id: true } },
      },
    });
    expect(updated.phone).toBe('+998903000099');
    expect(updated.fullName).toBe('New Name');
    expect(updated.parentId).toBe('parent-profile-1');
  });

  it('throws 409 ConflictException when updating self-profile phone to an already registered number', async () => {
    repository.findUserById.mockResolvedValue({
      id: 'user-1',
      fullName: 'Admin',
      phone: '+998901000001',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      specialist: null,
      parent: null,
    });
    prisma.user.update.mockRejectedValue({ code: 'P2002' });

    await expect(service.updateMe('user-1', { phone: '+998901000002' })).rejects.toThrow(
      ConflictException,
    );
  });

  it('throws 400 BadRequestException on invalid phone during self-profile update', async () => {
    repository.findUserById.mockResolvedValue({
      id: 'user-1',
      fullName: 'Admin',
      phone: '+998901000001',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      specialist: null,
      parent: null,
    });

    await expect(service.updateMe('user-1', { phone: '12345' })).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('executes phone/name self-profile update inside prisma.$transaction and logs audit entry', async () => {
    const existingSpecialist = {
      id: 'spec-user-1',
      fullName: 'Dr. Ali',
      phone: '+998901112233',
      role: Role.SPECIALIST,
      status: UserStatus.ACTIVE,
      specialist: { id: 'spec-1', status: 'ACTIVE' },
      parent: null,
    };
    repository.findUserById.mockResolvedValue(existingSpecialist);
    prisma.user.update.mockResolvedValue({
      ...existingSpecialist,
      phone: '+998909998877',
    });

    const result = await service.updateMe('spec-user-1', { phone: '+998909998877' });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.activityLog.create).toHaveBeenCalledWith({
      data: {
        userId: 'spec-user-1',
        action: 'SELF_PROFILE_UPDATED',
        entity: 'User',
        entityId: 'spec-user-1',
        description: 'Updated own user profile',
      },
    });
    expect(result.phone).toBe('+998909998877');
    expect(result.specialistId).toBe('spec-1');
  });
});
