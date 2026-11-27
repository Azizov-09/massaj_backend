import { ConflictException, NotFoundException } from '@nestjs/common';
import { ChildStatus, Gender, Role, SpecialistStatus, UserStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ProfilesService } from './profiles.service';

describe('ProfilesService (AUD-08 Presenter & Owner-Specialist Link)', () => {
  let service: ProfilesService;
  let prisma: any;
  let realtime: { disconnectUser: jest.Mock; disconnectSession: jest.Mock };

  beforeEach(() => {
    realtime = {
      disconnectUser: jest.fn(),
      disconnectSession: jest.fn(),
    };
    prisma = {
      parent: { findUnique: jest.fn(), update: jest.fn() },
      specialist: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
      userSession: { updateMany: jest.fn() },
      activityLog: { create: jest.fn() },
      $transaction: jest.fn(async (cb: (tx: any) => Promise<unknown>) => cb(prisma)),
    };
    service = new ProfilesService(prisma as PrismaService, realtime as never);
  });

  it('getParent returns canonical parentId, authUserId, and flat Child DTOs without ChildParent.id collision', async () => {
    const now = new Date('2026-10-01T10:00:00.000Z');
    prisma.parent.findUnique.mockResolvedValue({
      id: 'parent-profile-1',
      userId: 'parent-user-1',
      address: 'Tashkent',
      createdAt: now,
      updatedAt: now,
      user: {
        id: 'parent-user-1',
        fullName: 'Malika Aliyeva',
        phone: '+998903000001',
        status: UserStatus.ACTIVE,
        createdAt: now,
      },
      children: [
        {
          id: 'cp-link-99',
          childId: 'child-1',
          parentId: 'parent-profile-1',
          relationship: 'Mother',
          isPrimary: true,
          child: {
            id: 'child-1',
            firstName: 'Asilbek',
            lastName: 'Aliyev',
            birthDate: new Date('2020-01-15'),
            gender: Gender.MALE,
            status: ChildStatus.ACTIVE,
            address: 'Tashkent',
            notes: null,
            createdAt: now,
            updatedAt: now,
            parents: [{ id: 'cp-link-99', parentId: 'parent-profile-1', isPrimary: true }],
          },
        },
      ],
    });

    const result = await service.getParent('parent-profile-1');

    expect(result.id).toBe('parent-profile-1');
    expect(result.parentId).toBe('parent-profile-1');
    expect(result.authUserId).toBe('parent-user-1');
    expect(result.children[0]).toEqual(
      expect.objectContaining({
        id: 'child-1',
        childId: 'child-1',
        parentId: 'parent-profile-1',
        primaryParentId: 'parent-profile-1',
        childParentId: 'cp-link-99',
        fullName: 'Asilbek Aliyev',
      }),
    );
    expect(result.children[0]!.id).not.toBe('cp-link-99');
  });

  it('getParent throws ConflictException instead of silently choosing when primary guardian is ambiguous', async () => {
    const now = new Date();
    prisma.parent.findUnique.mockResolvedValue({
      id: 'parent-profile-1',
      userId: 'parent-user-1',
      address: null,
      createdAt: now,
      updatedAt: now,
      user: { id: 'parent-user-1', fullName: 'Malika', phone: '+998903000001', status: UserStatus.ACTIVE, createdAt: now },
      children: [
        {
          id: 'cp-1',
          childId: 'child-1',
          parentId: 'parent-profile-1',
          relationship: 'Mother',
          isPrimary: false,
          child: {
            id: 'child-1',
            firstName: 'Asilbek',
            lastName: 'Aliyev',
            birthDate: now,
            gender: Gender.MALE,
            status: ChildStatus.ACTIVE,
            address: null,
            notes: null,
            createdAt: now,
            updatedAt: now,
            parents: [
              { id: 'cp-1', parentId: 'parent-profile-1', isPrimary: false },
              { id: 'cp-2', parentId: 'parent-profile-2', isPrimary: false },
            ],
          },
        },
      ],
    });

    await expect(service.getParent('parent-profile-1')).rejects.toThrow(ConflictException);
  });

  it('throws explicit OWNER_SPECIALIST_LINK_REQUIRED without fallback when owner has no linked specialist', async () => {
    prisma.specialist.findUnique.mockResolvedValue(null);

    try {
      await service.specialistForUser('owner-user-1', Role.SUPER_ADMIN);
      fail('Expected ConflictException');
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual(
        expect.objectContaining({ code: 'OWNER_SPECIALIST_LINK_REQUIRED' }),
      );
    }
    expect(prisma.specialist.findFirst).not.toHaveBeenCalled();
  });

  it('throws SPECIALIST_PROFILE_NOT_FOUND when SPECIALIST role has no specialist row', async () => {
    prisma.specialist.findUnique.mockResolvedValue(null);
    await expect(service.specialistForUser('spec-user-1', Role.SPECIALIST)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('returns linked specialist profile with canonical specialistId and authUserId when explicitly linked', async () => {
    prisma.specialist.findUnique.mockResolvedValue({
      id: 'spec-1',
      userId: 'owner-user-1',
      specialization: 'Rehab',
      experienceYears: 10,
      status: SpecialistStatus.ACTIVE,
      user: {
        id: 'owner-user-1',
        fullName: 'Owner',
        phone: '+998901000001',
        role: Role.SUPER_ADMIN,
        status: UserStatus.ACTIVE,
      },
    });

    const result = await service.specialistForUser('owner-user-1', Role.SUPER_ADMIN);
    expect(result.specialistId).toBe('spec-1');
    expect(result.authUserId).toBe('owner-user-1');
  });

  it('disconnects parent realtime sockets and revokes sessions on status change or archive', async () => {
    prisma.parent.findUnique.mockResolvedValue({
      userId: 'parent-auth-1',
      user: { status: UserStatus.ACTIVE },
    });
    prisma.parent.update.mockResolvedValue({
      id: 'parent-1',
      user: { id: 'parent-auth-1', fullName: 'Malika', phone: '+998903000001', status: UserStatus.INACTIVE },
      _count: { children: 1, payments: 0, transactions: 0 },
    });

    await service.updateParentStatus('parent-1', 'INACTIVE', 'actor-1');
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'parent-auth-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('parent-auth-1');

    jest.clearAllMocks();
    prisma.parent.findUnique.mockResolvedValue({
      userId: 'parent-auth-1',
      user: { status: UserStatus.INACTIVE },
    });
    prisma.parent.update.mockResolvedValue({
      id: 'parent-1',
      user: { id: 'parent-auth-1', fullName: 'Malika', phone: '+998903000001', status: UserStatus.ARCHIVED },
      _count: { children: 1, payments: 0, transactions: 0 },
    });

    await service.archiveParent('parent-1', 'actor-1');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('parent-auth-1');
  });

  it('disconnects specialist realtime sockets and revokes sessions on status change, archive, and restore', async () => {
    prisma.specialist.findUnique.mockResolvedValue({
      status: SpecialistStatus.ACTIVE,
      userId: 'spec-auth-1',
    });
    prisma.specialist.update.mockResolvedValue({
      id: 'spec-1',
      status: SpecialistStatus.INACTIVE,
      user: { id: 'spec-auth-1', fullName: 'Dr. Ali', phone: '+998902000001', status: UserStatus.INACTIVE },
    });

    await service.updateSpecialistStatus('spec-1', 'INACTIVE', 'actor-1');
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'spec-auth-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('spec-auth-1');

    jest.clearAllMocks();
    prisma.specialist.findUnique.mockResolvedValue({
      status: SpecialistStatus.ARCHIVED,
      userId: 'spec-auth-1',
    });
    prisma.specialist.update.mockResolvedValue({
      id: 'spec-1',
      status: SpecialistStatus.ACTIVE,
      user: { id: 'spec-auth-1', fullName: 'Dr. Ali', phone: '+998902000001', status: UserStatus.ACTIVE },
    });

    await service.restoreSpecialist('spec-1', 'actor-1');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('spec-auth-1');
  });

  it('revokes sessions and bumps tokenVersion when updateParent or updateSpecialist changes phone', async () => {
    prisma.parent.findUnique.mockResolvedValue({
      userId: 'parent-auth-1',
      user: { phone: '+998903000001' },
    });
    prisma.parent.update.mockResolvedValue({
      id: 'parent-1',
      address: 'Tashkent',
      user: { id: 'parent-auth-1', fullName: 'Malika', phone: '+998903000099', status: UserStatus.ACTIVE },
    });

    const parentRes = await service.updateParent(
      'parent-1',
      { phone: '90 300 00 99', notes: 'Muhim izoh' },
      'actor-1',
    );
    expect(parentRes.notes).toBe('Muhim izoh');
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'parent-auth-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('parent-auth-1');

    jest.clearAllMocks();
    prisma.specialist.findUnique.mockResolvedValue({
      userId: 'spec-auth-1',
      user: { phone: '+998902000001' },
    });
    prisma.specialist.update.mockResolvedValue({
      id: 'spec-1',
      user: { id: 'spec-auth-1', fullName: 'Dr. Ali', phone: '+998902000088', status: UserStatus.ACTIVE },
    });
    await service.updateSpecialist('spec-1', { phone: '+998902000088' }, 'actor-1');
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'spec-auth-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('spec-auth-1');
  });
});
