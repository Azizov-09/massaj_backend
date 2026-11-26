import {
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserStatus } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { allowTrustedFrontendOrigin } from '../../common/utils/http-config.util';
import { redactErrorMessage } from '../../common/utils/redaction.util';
import { AppConfiguration } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';

interface JwtPayload {
  sub: string;
  sid: string;
  role: string;
  tv: number;
  exp: number;
}

interface SocketData {
  userId?: string;
  sessionId?: string;
  tokenVersion?: number;
}

interface AuthenticatedSocket extends Socket {
  data: SocketData;
}

@WebSocketGateway({
  cors: {
    origin: allowTrustedFrontendOrigin,
    credentials: true,
  },
  namespace: '/realtime',
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server!: Server;

  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly userSockets = new Map<string, Set<AuthenticatedSocket>>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<AppConfiguration>,
    private readonly prisma: PrismaService,
  ) {}

  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    try {
      const handshakeAuth: unknown = client.handshake.auth;
      const authToken =
        typeof handshakeAuth === 'object' &&
        handshakeAuth !== null &&
        'token' in handshakeAuth &&
        typeof handshakeAuth.token === 'string'
          ? handshakeAuth.token
          : undefined;
      const authorization = client.handshake.headers.authorization;
      const token =
        typeof authToken === 'string'
          ? authToken
          : authorization?.startsWith('Bearer ')
            ? authorization.slice(7)
            : undefined;
      if (!token) throw new WsException('Authentication token is required');

      const payload = await this.jwt.verifyAsync<JwtPayload>(token, {
        secret: this.config.getOrThrow('jwt.accessSecret', { infer: true }),
        algorithms: ['HS256'],
      });
      if (!payload.sid) throw new WsException('Access token is not bound to a session');
      const [user, session] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: payload.sub },
          select: { status: true, tokenVersion: true },
        }),
        this.prisma.userSession.findUnique({
          where: { id: payload.sid },
          select: { userId: true, revokedAt: true, expiresAt: true },
        }),
      ]);
      if (
        !user ||
        user.status !== UserStatus.ACTIVE ||
        user.tokenVersion !== payload.tv ||
        !session ||
        session.userId !== payload.sub ||
        session.revokedAt !== null ||
        session.expiresAt <= new Date()
      ) {
        throw new WsException('Session is no longer valid');
      }

      client.data.userId = payload.sub;
      client.data.sessionId = payload.sid;
      client.data.tokenVersion = payload.tv;
      await client.join(`user:${payload.sub}`);

      const existing = this.userSockets.get(payload.sub) ?? new Set<AuthenticatedSocket>();
      existing.add(client);
      this.userSockets.set(payload.sub, existing);

      const expiresInMs = Math.max(1000, payload.exp * 1000 - Date.now());
      const timer = setTimeout(() => client.disconnect(true), expiresInMs);
      timer.unref();
      this.expiryTimers.set(client.id, timer);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    const timer = this.expiryTimers.get(client.id);
    if (timer) clearTimeout(timer);
    this.expiryTimers.delete(client.id);
    const userId = client.data.userId;
    if (userId) {
      const sockets = this.userSockets.get(userId);
      if (sockets) {
        sockets.delete(client);
        if (sockets.size === 0) this.userSockets.delete(userId);
      }
    }
  }

  disconnectUser(userId: string): void {
    const sockets = this.userSockets.get(userId);
    if (!sockets) return;
    for (const sock of [...sockets]) {
      sock.disconnect(true);
      this.handleDisconnect(sock);
    }
  }

  disconnectSession(sessionId: string): void {
    for (const sockets of this.userSockets.values()) {
      for (const sock of [...sockets]) {
        if (sock.data.sessionId === sessionId) {
          sock.disconnect(true);
          this.handleDisconnect(sock);
        }
      }
    }
  }

  /**
   * Re-authorizes active user & session status in DB before delivering realtime payloads.
   * Disconnects any sockets whose session was revoked, user archived/deactivated, or tokenVersion bumped.
   */
  async emitToUser(userId: string, event: string, data: unknown): Promise<void> {
    const sockets = this.userSockets.get(userId);
    if (!sockets || sockets.size === 0) {
      return;
    }

    try {
      const sessionIds = [...sockets]
        .map((s) => s.data.sessionId)
        .filter((sid): sid is string => typeof sid === 'string');

      const [user, activeSessions] = await Promise.all([
        this.prisma.user.findUnique({
          where: { id: userId },
          select: { status: true, tokenVersion: true },
        }),
        sessionIds.length > 0
          ? this.prisma.userSession.findMany({
              where: {
                id: { in: sessionIds },
                userId,
                revokedAt: null,
                expiresAt: { gt: new Date() },
              },
              select: { id: true },
            })
          : Promise.resolve([]),
      ]);

      if (!user || user.status !== UserStatus.ACTIVE) {
        this.disconnectUser(userId);
        return;
      }

      const validSessionSet = new Set(activeSessions.map((s) => s.id));
      let hasValidSocket = false;
      for (const sock of [...sockets]) {
        const sid = sock.data.sessionId;
        const tv = sock.data.tokenVersion;
        if (!sid || !validSessionSet.has(sid) || tv !== user.tokenVersion) {
          sock.disconnect(true);
          this.handleDisconnect(sock);
        } else {
          hasValidSocket = true;
        }
      }

      if (hasValidSocket && this.server) {
        this.server.to(`user:${userId}`).emit(event, data);
      }
    } catch (error) {
      this.logger.warn(`Realtime delivery authorization check failed: ${redactErrorMessage(error)}`);
    }
  }

  @SubscribeMessage('ping')
  handlePing(@ConnectedSocket() client: Socket): void {
    client.emit('pong', { ts: Date.now() });
  }
}
