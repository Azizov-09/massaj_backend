import { ConflictException } from '@nestjs/common';
import { ChildStatus, Gender } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { FinanceService } from '../finance/finance.service';
import { PortalsService } from './portals.service';

describe('PortalsService (AUD-08 Flat Child Presenter)', () => {
  let service: PortalsService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      childParent: { findMany: jest.fn() },
      parent: { findUnique: jest.fn() },
      specialist: { findUnique: jest.fn() },
    };
    service = new PortalsService(prisma as PrismaService, {} as FinanceService);
  });

  it('presents parent children as flat Child DTO with explicit childId, parentId, childParentId (never ChildParent.id as id)', async () => {
    const now = new Date('2026-10-01T10:00:00.000Z');
    prisma.childParent.findMany.mockResolvedValue([
      {
        id: 'cp-join-1',
        childId: 'child-1',
        parentId: 'parent-1',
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
          parents: [{ id: 'cp-join-1', parentId: 'parent-1', isPrimary: true }],
        },
      },
    ]);

    const rows = await service.parentChildren('parent-user-1');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        id: 'child-1',
        childId: 'child-1',
        parentId: 'parent-1',
        primaryParentId: 'parent-1',
        childParentId: 'cp-join-1',
        fullName: 'Asilbek Aliyev',
      }),
    );
    expect(rows[0]!.id).not.toBe('cp-join-1');
  });

  it('throws ConflictException when multiple guardians exist without a designated primary guardian', async () => {
    const now = new Date();
    prisma.childParent.findMany.mockResolvedValue([
      {
        id: 'cp-1',
        childId: 'child-1',
        parentId: 'parent-1',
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
            { id: 'cp-1', parentId: 'parent-1', isPrimary: false },
            { id: 'cp-2', parentId: 'parent-2', isPrimary: false },
          ],
        },
      },
    ]);

    await expect(service.parentChildren('parent-user-1')).rejects.toThrow(ConflictException);
  });

  it('throws ConflictException when multiple primary guardians are marked primary on the same child', async () => {
    const now = new Date();
    prisma.childParent.findMany.mockResolvedValue([
      {
        id: 'cp-1',
        childId: 'child-1',
        parentId: 'parent-1',
        relationship: 'Mother',
        isPrimary: true,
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
            { id: 'cp-1', parentId: 'parent-1', isPrimary: true },
            { id: 'cp-2', parentId: 'parent-2', isPrimary: true },
          ],
        },
      },
    ]);

    await expect(service.parentChildren('parent-user-1')).rejects.toThrow(ConflictException);
  });
});
