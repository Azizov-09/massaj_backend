import { ConflictException, NotFoundException } from '@nestjs/common';
import { ChildStatus, Gender, Role, SpecialistStatus, UserStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ProfilesService } from './profiles.service';

describe('ProfilesService (AUD-08 Presenter & Owner-Specialist Link)', () => {
  let service: ProfilesService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      parent: { findUnique: jest.fn() },
      specialist: { findUnique: jest.fn(), findFirst: jest.fn() },
    };
    service = new ProfilesService(prisma as PrismaService);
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
});
