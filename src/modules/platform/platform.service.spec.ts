import { InternalServerErrorException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { validate } from 'class-validator';
import { AccessService } from '../../common/services/access.service';
import { PrismaService } from '../../database/prisma.service';
import { ActivityLogQueryDto } from './dto/platform.dto';
import { PlatformService } from './platform.service';

describe('PlatformService (AUD-19 ActivityLog Presenter & Bounds)', () => {
  let service: PlatformService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
      activityLog: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    service = new PlatformService(prisma as PrismaService, {} as AccessService);
  });

  it('returns real actorId/actorName/actorRole and nullable actor fields for system events (never Sistema/ADMIN)', async () => {
    const ts1 = new Date('2026-11-25T10:00:00.000Z');
    const ts2 = new Date('2026-11-25T09:59:00.000Z');
    prisma.activityLog.findMany.mockResolvedValue([
      {
        id: 'log-user',
        userId: 'u-1',
        action: 'PAYMENT_RECORDED',
        entity: 'Payment',
        entityId: 'pay-1',
        description: 'Top up',
        metadata: null,
        createdAt: ts1,
        user: { id: 'u-1', fullName: 'Dilnoza Owner', role: Role.SUPER_ADMIN },
      },
      {
        id: 'log-system',
        userId: null,
        action: 'SCHEDULED_REMINDER',
        entity: 'OutboxEvent',
        entityId: null,
        description: 'Background sweep',
        metadata: { count: 2 },
        createdAt: ts2,
        user: null,
      },
    ]);
    prisma.activityLog.count.mockResolvedValue(2);

    const res = await service.activityLogs({ page: 1, limit: 250 });

    expect(prisma.activityLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 100,
      }),
    );
    expect(res.meta).toEqual({ page: 1, limit: 100, total: 2, totalPages: 1 });
    expect(res.items[0]).toEqual(
      expect.objectContaining({
        id: 'log-user',
        actorId: 'u-1',
        actorName: 'Dilnoza Owner',
        actorRole: Role.SUPER_ADMIN,
        action: 'PAYMENT_RECORDED',
        entity: 'Payment',
        entityId: 'pay-1',
        timestamp: '2026-11-25T10:00:00.000Z',
      }),
    );
    expect(res.items[1]).toEqual(
      expect.objectContaining({
        id: 'log-system',
        userId: null,
        actorId: null,
        actorName: null,
        actorRole: null,
        timestamp: '2026-11-25T09:59:00.000Z',
      }),
    );
  });

  it('fails closed when non-null userId has missing User relation instead of inventing fallback actor', async () => {
    prisma.activityLog.findMany.mockResolvedValue([
      {
        id: 'log-corrupt',
        userId: 'missing-user',
        action: 'SETTINGS_UPDATED',
        entity: 'CenterSettings',
        entityId: 's-1',
        description: 'Corrupt',
        metadata: null,
        createdAt: new Date(),
        user: null,
      },
    ]);
    prisma.activityLog.count.mockResolvedValue(1);

    await expect(service.activityLogs(1, 20)).rejects.toThrow(InternalServerErrorException);
  });

  it('rejects limit > 100 in ActivityLogQueryDto', async () => {
    const dto = Object.assign(new ActivityLogQueryDto(), { page: 1, limit: 101 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'limit')).toBe(true);
  });
});
