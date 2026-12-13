import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Role, UserStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AdminsService } from './admins.service';

describe('AdminsService (Session Revocation & Realtime Disconnect)', () => {
  let service: AdminsService;
  let prisma: {
    user: { findFirst: jest.Mock; count: jest.Mock; update: jest.Mock };
    userSession: { updateMany: jest.Mock };
    activityLog: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  let realtime: { disconnectUser: jest.Mock };

  beforeEach(() => {
    realtime = { disconnectUser: jest.fn() };
    prisma = {
      user: {
        findFirst: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
      },
      userSession: { updateMany: jest.fn() },
      activityLog: { create: jest.fn() },
      $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma)),
    };
    service = new AdminsService(prisma as unknown as PrismaService, realtime as never);
  });

  it('bumps tokenVersion, revokes sessions, and disconnects realtime sockets on security update', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      admin: { id: 'adm-row-2' },
    });
    prisma.user.update.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.BLOCKED,
      updatedAt: new Date(),
    });

    await service.update('admin-2', { status: UserStatus.BLOCKED }, 'super-1');

    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: UserStatus.BLOCKED,
          tokenVersion: { increment: 1 },
        }),
      }),
    );
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'admin-2', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('admin-2');
  });

  it('does not disconnect realtime sockets on name-only profile update', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      admin: { id: 'adm-row-2' },
    });
    prisma.user.update.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Renamed Admin',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      updatedAt: new Date(),
    });

    await service.update('admin-2', { fullName: 'Renamed Admin' }, 'super-1');

    expect(prisma.userSession.updateMany).not.toHaveBeenCalled();
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it('bumps tokenVersion, revokes sessions, and disconnects realtime sockets when admin phone changes', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      admin: { id: 'adm-row-2' },
    });
    prisma.user.update.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998909998877',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      updatedAt: new Date(),
    });

    await service.update('admin-2', { phone: '90 999 88 77' }, 'super-1');

    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          phone: '+998909998877',
          tokenVersion: { increment: 1 },
        }),
      }),
    );
    expect(prisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 'admin-2', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(realtime.disconnectUser).toHaveBeenCalledWith('admin-2');
  });

  it('disconnects realtime sockets when deactivating, archiving, activating, or restoring an admin', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ACTIVE,
      admin: { id: 'adm-row-2' },
    });
    prisma.user.update.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.INACTIVE,
      updatedAt: new Date(),
    });

    await service.deactivate('admin-2', 'super-1');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('admin-2');

    jest.clearAllMocks();
    prisma.user.findFirst.mockResolvedValue({
      id: 'admin-2',
      fullName: 'Admin Two',
      phone: '+998901000002',
      role: Role.ADMIN,
      status: UserStatus.ARCHIVED,
      admin: { id: 'adm-row-2' },
    });
    await expect(service.deactivate('admin-2', 'super-1')).rejects.toThrow(ConflictException);

    await service.restore('admin-2', 'super-1');
    expect(realtime.disconnectUser).toHaveBeenCalledWith('admin-2');
  });

  it('blocks demoting or disabling the last active SUPER_ADMIN', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'super-2',
      fullName: 'Last Super',
      phone: '+998901000003',
      role: Role.SUPER_ADMIN,
      status: UserStatus.ACTIVE,
      admin: { id: 'adm-row-3' },
    });
    prisma.user.count.mockResolvedValue(1);

    await expect(service.deactivate('super-2', 'super-1')).rejects.toThrow(ForbiddenException);
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });

  it.each(['update', 'deactivate'] as const)('rechecks the last owner after a serialization conflict in %s', async operation => {
    prisma.user.findFirst.mockResolvedValue({ id: 'super-2', role: Role.SUPER_ADMIN, status: UserStatus.ACTIVE });
    prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('serialization conflict'), { code: 'P2034' }));
    prisma.user.count.mockResolvedValue(1);
    const result = operation === 'update'
      ? service.update('super-2', { status: UserStatus.INACTIVE }, 'super-1')
      : service.deactivate('super-2', 'super-1');
    await expect(result).rejects.toThrow(ForbiddenException);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(realtime.disconnectUser).not.toHaveBeenCalled();
  });
});
