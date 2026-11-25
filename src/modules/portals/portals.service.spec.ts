import { ConflictException, NotFoundException } from '@nestjs/common';
import { ChildStatus, Gender, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { FinanceService } from '../finance/finance.service';
import { PortalsService } from './portals.service';

describe('PortalsService (P6 Paginated Parent Portal & Scoping)', () => {
  let service: PortalsService;
  let prisma: any;
  let finance: any;

  beforeEach(() => {
    prisma = {
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
      parent: { findUnique: jest.fn().mockResolvedValue({ id: 'parent-1' }) },
      childParent: { findMany: jest.fn(), count: jest.fn() },
      assessment: { findMany: jest.fn(), count: jest.fn() },
      attendance: { findMany: jest.fn(), count: jest.fn() },
      progressEntry: { findMany: jest.fn(), count: jest.fn() },
    };
    finance = {
      payments: jest.fn().mockResolvedValue({ items: [], meta: { page: 1, limit: 50, total: 0, totalPages: 0 } }),
      stateForParent: jest.fn().mockResolvedValue({ parentId: 'parent-1', net: 50_000, balance: 50_000, debt: 0 }),
      parentMyTransactions: jest.fn(),
    };
    service = new PortalsService(prisma as PrismaService, finance as FinanceService);
  });

  it('presents paginated flat Child DTO scoped by Parent.id with limit <= 100 clamping', async () => {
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
    prisma.childParent.count.mockResolvedValue(1);

    const res = await service.parentChildren('parent-user-1', 1, 250);

    expect(prisma.childParent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { parentId: 'parent-1' },
        orderBy: [{ child: { createdAt: 'desc' } }, { id: 'desc' }],
        take: 100,
      }),
    );
    expect(res.meta).toEqual({ page: 1, limit: 100, total: 1, totalPages: 1 });
    expect(res.items[0]).toEqual(
      expect.objectContaining({
        id: 'child-1',
        childId: 'child-1',
        parentId: 'parent-1',
        primaryParentId: 'parent-1',
        childParentId: 'cp-join-1',
        fullName: 'Asilbek Aliyev',
      }),
    );
    expect(res.items[0]!.id).not.toBe('cp-join-1');
  });

  it('scopes my-payments strictly to authenticated Parent.id (no co-guardian payment leak)', async () => {
    await service.parentPayments('parent-user-1', { page: 2, limit: 150 });
    expect(finance.payments).toHaveBeenCalledWith('parent-1', undefined, 2, 100, undefined, undefined);
  });

  it('returns null assessment scores and recordedBy string across portal assessments/progress pagination', async () => {
    const now = new Date('2026-11-01T10:00:00.000Z');
    prisma.assessment.findMany.mockResolvedValue([
      {
        id: 'assess-1',
        childId: 'child-1',
        specialistId: 'spec-1',
        movement: 'Good',
        coordination: null,
        flexibility: null,
        activityTolerance: null,
        sessionResponse: null,
        movementScore: null,
        coordinationScore: null,
        flexibilityScore: null,
        activityToleranceScore: null,
        sessionResponseScore: null,
        professionalObservation: 'Steady',
        assessedAt: now,
        createdAt: now,
        updatedAt: now,
        child: { id: 'child-1', firstName: 'Asilbek', lastName: 'Aliyev' },
        specialist: { id: 'spec-1', user: { fullName: 'Dr. Owner' } },
      },
    ]);
    prisma.assessment.count.mockResolvedValue(1);

    const assessRes = await service.parentAssessments('parent-user-1', 1, 20);
    expect(assessRes.items[0]?.movementScore).toBeNull();
    expect(assessRes.items[0]?.legacyText.movement).toBe('Good');

    prisma.progressEntry.findMany.mockResolvedValue([
      {
        id: 'prog-1',
        childId: 'child-1',
        specialistId: 'spec-1',
        createdById: 'admin-1',
        title: 'Milestone',
        description: 'Done',
        occurredAt: now,
        createdAt: now,
        updatedAt: now,
        child: { id: 'child-1', firstName: 'Asilbek', lastName: 'Aliyev' },
        specialist: { id: 'spec-1', user: { fullName: 'Dr. Owner' } },
        createdBy: { id: 'admin-1', fullName: 'Admin User', role: Role.ADMIN },
      },
    ]);
    prisma.progressEntry.count.mockResolvedValue(1);

    const progRes = await service.parentProgress('parent-user-1', 1, 20);
    expect(progRes.items[0]?.recordedBy).toBe('Admin User');
    expect(progRes.items[0]?.authorUserId).toBe('admin-1');
  });

  it('throws NotFoundException when authenticated user has no Parent profile', async () => {
    prisma.parent.findUnique.mockResolvedValue(null);
    await expect(service.parentState('no-parent')).rejects.toThrow(NotFoundException);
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
    prisma.childParent.count.mockResolvedValue(1);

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
    prisma.childParent.count.mockResolvedValue(1);

    await expect(service.parentChildren('parent-user-1')).rejects.toThrow(ConflictException);
  });
});
