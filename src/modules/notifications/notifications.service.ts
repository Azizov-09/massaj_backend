import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import {
  NotificationChannel,
  NotificationDeliveryStatus,
  NotificationPriority,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { ConfigService } from '@nestjs/config';
import { AppConfiguration } from '../../config/configuration';
import { UpdateNotificationPreferencesDto } from './dto/preferences.dto';
import { RealtimeGateway } from '../../infrastructure/realtime/realtime.gateway';

export interface CreateNotificationInput {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  priority?: NotificationPriority;
  relatedEntity?: string;
  relatedEntityId?: string;
  dedupeKey?: string;
  allowSms?: boolean;
}

export interface PresentedNotificationDto {
  id: string;
  userId: string;
  recipientUserId: string;
  type: string;
  priority: NotificationPriority;
  title: string;
  message: string;
  isRead: boolean;
  readAt: string | null;
  relatedEntity: { type: string; id: string | null } | null;
  relatedEntityType: string | null;
  relatedEntityId: string | null;
  dedupeKey: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  deliveries?: Array<{ channel: NotificationChannel; status: NotificationDeliveryStatus; sentAt?: Date | null }>;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfiguration>,
    @Optional() private readonly realtime?: RealtimeGateway,
  ) {}

  /**
   * Create a notification (and optional SMS delivery record).
   * Accepts an optional Prisma transaction client for atomic writes inside transactions.
   */
  async create(
    input: CreateNotificationInput,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<PresentedNotificationDto | undefined> {
    if (input.dedupeKey) {
      const existing = await tx.notification.findUnique({
        where: { dedupeKey: input.dedupeKey },
        select: { id: true },
      });
      if (existing) return;
    }

    const notification = await tx.notification.create({
      data: {
        userId: input.userId,
        type: input.type,
        priority: input.priority ?? NotificationPriority.NORMAL,
        title: input.title,
        message: input.message,
        relatedEntity: input.relatedEntity,
        relatedEntityId: input.relatedEntityId,
        dedupeKey: input.dedupeKey,
      },
    });

    const presented = this.presentNotification(notification);
    if (tx === this.prisma) {
      void this.realtime?.emitToUser(input.userId, 'notification:new', presented);
    }

    if (input.allowSms && (await this.allowsSms(input.userId, input.type, tx))) {
      await tx.notificationDelivery.create({
        data: {
          notificationId: notification.id,
          channel: NotificationChannel.SMS,
          provider: process.env.SMS_PROVIDER,
        },
      });
      await tx.outboxEvent.create({
        data: {
          eventType: 'SEND_SMS_NOTIFICATION',
          aggregateType: 'Notification',
          aggregateId: notification.id,
          payload: { notificationId: notification.id },
        },
      });
    }

    return presented;
  }

  emitRealtimeNotification(recipientUserId: string, notification: unknown): void {
    void this.realtime?.emitToUser(recipientUserId, 'notification:new', notification);
  }

  async listForUser(recipientUserId: string, page = 1, limit = 20) {
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));

    const [items, total, unreadCount] = await this.prisma.$transaction([
      this.prisma.notification.findMany({
        where: { userId: recipientUserId },
        include: { deliveries: { select: { channel: true, status: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.notification.count({ where: { userId: recipientUserId } }),
      this.prisma.notification.count({ where: { userId: recipientUserId, readAt: null } }),
    ]);

    return {
      items: items.map((item) => this.presentNotification(item)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
      unreadCount,
    };
  }

  async getOne(id: string, recipientUserId: string): Promise<PresentedNotificationDto> {
    const notification = await this.prisma.notification.findFirst({
      where: { id, userId: recipientUserId },
      include: { deliveries: { select: { channel: true, status: true, sentAt: true } } },
    });
    if (!notification) throw new NotFoundException('Notification not found');
    return this.presentNotification(notification);
  }

  async unreadCount(recipientUserId: string): Promise<{ count: number }> {
    const count = await this.prisma.notification.count({ where: { userId: recipientUserId, readAt: null } });
    return { count };
  }

  async markRead(id: string, recipientUserId: string): Promise<PresentedNotificationDto> {
    const item = await this.prisma.notification.findFirst({ where: { id, userId: recipientUserId } });
    if (!item) throw new NotFoundException('Notification not found');
    const updated = await this.prisma.notification.update({
      where: { id },
      data: { readAt: item.readAt ?? new Date() },
    });
    return this.presentNotification(updated);
  }

  async markUnread(id: string, recipientUserId: string): Promise<PresentedNotificationDto> {
    const item = await this.prisma.notification.findFirst({ where: { id, userId: recipientUserId } });
    if (!item) throw new NotFoundException('Notification not found');
    const updated = await this.prisma.notification.update({
      where: { id },
      data: { readAt: null },
    });
    return this.presentNotification(updated);
  }

  async markAllRead(recipientUserId: string) {
    const now = new Date();
    await this.prisma.notification.updateMany({ where: { userId: recipientUserId, readAt: null }, data: { readAt: now } });
    return { success: true };
  }

  preferences(recipientUserId: string) {
    return this.prisma.notificationPreference.upsert({
      where: { userId: recipientUserId },
      create: { userId: recipientUserId },
      update: {},
    });
  }

  updatePreferences(recipientUserId: string, dto: UpdateNotificationPreferencesDto) {
    return this.prisma.notificationPreference.upsert({
      where: { userId: recipientUserId },
      create: { userId: recipientUserId, ...dto },
      update: dto,
    });
  }

  private presentNotification<
    T extends {
      id: string;
      userId: string;
      type?: NotificationType;
      priority?: NotificationPriority;
      title?: string;
      message?: string;
      relatedEntity?: string | null;
      relatedEntityId?: string | null;
      dedupeKey?: string | null;
      readAt?: Date | string | null;
      createdAt?: Date | string;
      updatedAt?: Date | string;
      deliveries?: Array<{ channel: NotificationChannel; status: NotificationDeliveryStatus; sentAt?: Date | null }>;
    },
  >(notification: T): PresentedNotificationDto {
    const rawType = notification.type ?? NotificationType.SYSTEM;
    const canonicalEnum =
      rawType === NotificationType.ANNOUNCEMENT ? NotificationType.SYSTEM : rawType;
    const lowercaseType = canonicalEnum.toLowerCase();

    const readAtIso =
      notification.readAt instanceof Date
        ? notification.readAt.toISOString()
        : (notification.readAt ?? null);
    const createdAtIso =
      notification.createdAt instanceof Date
        ? notification.createdAt.toISOString()
        : (notification.createdAt ?? null);
    const updatedAtIso =
      notification.updatedAt instanceof Date
        ? notification.updatedAt.toISOString()
        : (notification.updatedAt ?? null);

    const relatedEntityType = notification.relatedEntity ?? null;
    const relatedEntityId = notification.relatedEntityId ?? null;
    const relatedEntity =
      relatedEntityType || relatedEntityId
        ? { type: relatedEntityType ?? 'Unknown', id: relatedEntityId }
        : null;

    return {
      id: notification.id,
      userId: notification.userId,
      recipientUserId: notification.userId,
      type: lowercaseType,
      priority: notification.priority ?? NotificationPriority.NORMAL,
      title: notification.title ?? '',
      message: notification.message ?? '',
      isRead: readAtIso !== null,
      readAt: readAtIso,
      relatedEntity,
      relatedEntityType,
      relatedEntityId,
      dedupeKey: notification.dedupeKey ?? null,
      createdAt: createdAtIso,
      updatedAt: updatedAtIso,
      ...(notification.deliveries !== undefined ? { deliveries: notification.deliveries } : {}),
    };
  }

  async deliveryAnalytics() {
    const byChannel = await this.prisma.notificationDelivery.groupBy({
      by: ['channel'],
      _count: { _all: true },
      orderBy: { channel: 'asc' },
    });
    const byStatus = await this.prisma.notificationDelivery.groupBy({
      by: ['status'],
      _count: { _all: true },
      orderBy: { status: 'asc' },
    });
    const [total, unread] = await this.prisma.$transaction([
      this.prisma.notification.count(),
      this.prisma.notification.count({ where: { readAt: null } }),
    ]);
    const statusMap = new Map<NotificationDeliveryStatus, number>(byStatus.map((r) => [r.status, r._count._all]));
    const channelMap = new Map<NotificationChannel, number>(byChannel.map((r) => [r.channel, r._count._all]));
    const smsSent = statusMap.get(NotificationDeliveryStatus.SENT) ?? 0;
    const smsFailed = statusMap.get(NotificationDeliveryStatus.FAILED) ?? 0;
    const smsPending = statusMap.get(NotificationDeliveryStatus.PENDING) ?? 0;
    const smsQueued = channelMap.get(NotificationChannel.SMS) ?? 0;
    const deliveryTotal = smsQueued;
    return {
      totalNotifications: total,
      unreadNotifications: unread,
      smsQueued,
      smsSent,
      smsFailed,
      smsPending,
      deliveryRate: deliveryTotal > 0 ? ((smsSent / deliveryTotal) * 100).toFixed(1) : '0.0',
      failureRate: deliveryTotal > 0 ? ((smsFailed / deliveryTotal) * 100).toFixed(1) : '0.0',
      byChannel,
      byStatus,
    };
  }

  private async allowsSms(
    userId: string,
    type: NotificationType,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (!this.config.getOrThrow('sms.enabled', { infer: true })) return false;
    const preference = await tx.notificationPreference.findUnique({ where: { userId } });
    if (!preference) return false;
    const fields: Partial<Record<NotificationType, keyof typeof preference>> = {
      PAYMENT: 'paymentSms',
      DEBT: 'debtSms',
    };
    const field = fields[type];
    return field ? Boolean(preference[field]) : false;
  }
}
