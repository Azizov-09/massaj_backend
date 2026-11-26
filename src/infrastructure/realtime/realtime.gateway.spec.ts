import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserStatus } from '@prisma/client';
import { AppConfiguration } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { RealtimeGateway } from './realtime.gateway';

describe('RealtimeGateway session authentication', () => {
  const jwt = { verifyAsync: jest.fn() };
  const config = { getOrThrow: jest.fn().mockReturnValue('access-secret') };
  const prisma = {
    user: { findUnique: jest.fn() },
    userSession: { findUnique: jest.fn() },
  };
  let gateway: RealtimeGateway;
  let client: any;

  beforeEach(() => {
    jest.clearAllMocks();
    gateway = new RealtimeGateway(
      jwt as unknown as JwtService,
      config as unknown as ConfigService<AppConfiguration>,
      prisma as unknown as PrismaService,
    );
    client = {
      id: 'socket-1',
      data: {},
      handshake: { auth: { token: 'access-token' }, headers: {} },
      join: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
  });

  it('joins a user room only for an active token-bound session', async () => {
    jwt.verifyAsync.mockResolvedValue({
      sub: 'user-1',
      sid: 'session-1',
      tv: 2,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    prisma.user.findUnique.mockResolvedValue({ status: UserStatus.ACTIVE, tokenVersion: 2 });
    prisma.userSession.findUnique.mockResolvedValue({
      userId: 'user-1',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await gateway.handleConnection(client);

    expect(client.join).toHaveBeenCalledWith('user:user-1');
    expect(client.disconnect).not.toHaveBeenCalled();
    gateway.handleDisconnect(client);
  });

  it('disconnects a socket whose backing session was revoked', async () => {
    jwt.verifyAsync.mockResolvedValue({
      sub: 'user-1',
      sid: 'session-1',
      tv: 2,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    prisma.user.findUnique.mockResolvedValue({ status: UserStatus.ACTIVE, tokenVersion: 2 });
    prisma.userSession.findUnique.mockResolvedValue({
      userId: 'user-1',
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await gateway.handleConnection(client);

    expect(client.join).not.toHaveBeenCalled();
    expect(client.disconnect).toHaveBeenCalledWith(true);
  });

  it('re-checks active user status and session at emitToUser time and disconnects revoked/archived sockets', async () => {
    jwt.verifyAsync.mockResolvedValue({
      sub: 'user-1',
      sid: 'session-1',
      tv: 2,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    prisma.user.findUnique.mockResolvedValueOnce({ status: UserStatus.ACTIVE, tokenVersion: 2 });
    prisma.userSession.findUnique.mockResolvedValueOnce({
      userId: 'user-1',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const emitMock = jest.fn();
    (gateway as unknown as { server: unknown }).server = {
      to: jest.fn().mockReturnValue({ emit: emitMock }),
    };

    await gateway.handleConnection(client);

    // Emit while session is still active -> delivers event
    prisma.user.findUnique.mockResolvedValueOnce({ status: UserStatus.ACTIVE, tokenVersion: 2 });
    (prisma as any).userSession.findMany = jest.fn().mockResolvedValueOnce([{ id: 'session-1' }]);
    await gateway.emitToUser('user-1', 'notification:new', { id: 'n1' });
    expect(emitMock).toHaveBeenCalledWith('notification:new', { id: 'n1' });

    // User subsequently logged out / session revoked in DB -> next emit disconnects instead of delivering
    emitMock.mockClear();
    prisma.user.findUnique.mockResolvedValueOnce({ status: UserStatus.ACTIVE, tokenVersion: 3 });
    (prisma as any).userSession.findMany.mockResolvedValueOnce([]);
    await gateway.emitToUser('user-1', 'notification:new', { id: 'n2' });

    expect(client.disconnect).toHaveBeenCalledWith(true);
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('proactively disconnects sockets when disconnectUser or disconnectSession is called', async () => {
    jwt.verifyAsync.mockResolvedValue({
      sub: 'user-2',
      sid: 'session-2',
      tv: 1,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    prisma.user.findUnique.mockResolvedValue({ status: UserStatus.ACTIVE, tokenVersion: 1 });
    prisma.userSession.findUnique.mockResolvedValue({
      userId: 'user-2',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await gateway.handleConnection(client);
    gateway.disconnectUser('user-2');

    expect(client.disconnect).toHaveBeenCalledWith(true);
  });
});
