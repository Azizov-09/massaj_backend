import { NotificationChannel, NotificationType } from '@prisma/client';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../../database/prisma.service';
import { ConfigService } from '@nestjs/config';

describe('NotificationsService (Preferences & Deduplication)', () => {
  let service: NotificationsService;
  let mockPrisma: any;
  let mockConfig: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn(async (cb) => {
        if (typeof cb === 'function') {
          return cb(mockPrisma);
        }
        return Promise.all(cb);
      }),
      notification: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      notificationPreference: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
      },
      notificationDelivery: {
        create: jest.fn(),
        findFirst: jest.fn(),
        groupBy: jest.fn(),
      },
      outboxEvent: {
        create: jest.fn(),
      },
    };

    mockConfig = {
      getOrThrow: jest.fn((key: string) => {
        if (key === 'sms.enabled') return true;
        return null;
      }),
    };

    service = new NotificationsService(
      mockPrisma as unknown as PrismaService,
      mockConfig as unknown as ConfigService<any>,
    );
  });

  describe('Deduplication', () => {
    it('skips notification creation if dedupeKey already exists', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue({ id: 'existing-notif-id' });

      await service.create({
        userId: 'user-1',
        type: NotificationType.PAYMENT,
        title: 'Payment Receipt',
        message: 'Receipt text',
        dedupeKey: 'payment:receipt-1',
      });

      expect(mockPrisma.notification.findUnique).toHaveBeenCalledWith({
        where: { dedupeKey: 'payment:receipt-1' },
        select: { id: true },
      });
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
      expect(mockPrisma.notificationDelivery.create).not.toHaveBeenCalled();
    });

    it('creates notification and evaluates delivery when dedupeKey is new', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({
        id: 'new-notif-id',
        userId: 'user-1',
        type: NotificationType.PAYMENT,
      });
      mockPrisma.notificationPreference.findUnique.mockResolvedValue({
        paymentSms: true,
      });

      await service.create({
        userId: 'user-1',
        type: NotificationType.PAYMENT,
        title: 'Payment Received',
        message: 'You have a new payment',
        dedupeKey: 'payment:pay-1',
        allowSms: true,
      });

      expect(mockPrisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          type: NotificationType.PAYMENT,
          dedupeKey: 'payment:pay-1',
        }),
      });
      expect(mockPrisma.notificationDelivery.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          notificationId: 'new-notif-id',
          channel: NotificationChannel.SMS,
        }),
      });
      expect(mockPrisma.outboxEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventType: 'SEND_SMS_NOTIFICATION',
          aggregateType: 'Notification',
          aggregateId: 'new-notif-id',
        }),
      });
    });
  });

  describe('Notification Preferences Evaluation', () => {
    it('does not queue SMS if user disabled SMS for this notification type', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({
        id: 'notif-2',
        userId: 'user-1',
        type: NotificationType.PAYMENT,
      });
      // User disabled paymentSms
      mockPrisma.notificationPreference.findUnique.mockResolvedValue({
        paymentSms: false,
      });

      await service.create({
        userId: 'user-1',
        type: NotificationType.PAYMENT,
        title: 'Payment Received',
        message: 'Paid 100k',
        allowSms: true,
      });

      expect(mockPrisma.notificationDelivery.create).not.toHaveBeenCalled();
      expect(mockPrisma.outboxEvent.create).not.toHaveBeenCalled();
    });

    it('does not queue SMS if SMS_ENABLED is false globally', async () => {
      mockConfig.getOrThrow.mockReturnValue(false); // SMS disabled globally
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({
        id: 'notif-3',
        userId: 'user-1',
        type: NotificationType.DEBT,
      });

      await service.create({
        userId: 'user-1',
        type: NotificationType.DEBT,
        title: 'Debt Created',
        message: 'Debt 50k',
        allowSms: true,
      });

      expect(mockPrisma.notificationDelivery.create).not.toHaveBeenCalled();
    });

    it('does not queue SMS if allowSms is false (e.g. routine clinical notes)', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({
        id: 'notif-4',
        userId: 'user-1',
        type: NotificationType.ASSESSMENT,
      });

      await service.create({
        userId: 'user-1',
        type: NotificationType.ASSESSMENT,
        title: 'Assessment Recorded',
        message: 'Assessment summary',
        allowSms: false,
      });

      expect(mockPrisma.notificationDelivery.create).not.toHaveBeenCalled();
    });
  });

  describe('Real-time Transaction Decoupling (Premature Side-Effect Protection)', () => {
    let mockRealtime: any;
    let serviceWithRealtime: NotificationsService;

    beforeEach(() => {
      mockRealtime = {
        emitToUser: jest.fn(),
      };
      serviceWithRealtime = new NotificationsService(
        mockPrisma as unknown as PrismaService,
        mockConfig as unknown as ConfigService<any>,
        mockRealtime,
      );
    });

    it('does NOT broadcast WebSocket event when create is invoked inside an external transaction', async () => {
      const mockTx: any = {
        notification: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'tx-notif-1', userId: 'user-1' }),
        },
        notificationPreference: { findUnique: jest.fn().mockResolvedValue(null) },
      };

      await serviceWithRealtime.create(
        {
          userId: 'user-1',
          type: NotificationType.PAYMENT,
          title: 'Payment in Tx',
          message: 'Tx text',
          allowSms: false,
        },
        mockTx,
      );

      // Verify notification created in transaction
      expect(mockTx.notification.create).toHaveBeenCalled();
      // Verify premature WebSocket event was NOT emitted!
      expect(mockRealtime.emitToUser).not.toHaveBeenCalled();
    });

    it('broadcasts WebSocket event immediately when running outside an external transaction', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue(null);
      mockPrisma.notification.create.mockResolvedValue({ id: 'standalone-notif', userId: 'user-2' });

      await serviceWithRealtime.create({
        userId: 'user-2',
        type: NotificationType.SYSTEM,
        title: 'System message',
        message: 'System alert',
        allowSms: false,
      });

      expect(mockRealtime.emitToUser).toHaveBeenCalledWith(
        'user-2',
        'notification:new',
        expect.objectContaining({ id: 'standalone-notif' }),
      );
    });

    it('emits event when emitRealtimeNotification is explicitly called post-commit', () => {
      serviceWithRealtime.emitRealtimeNotification('user-3', { id: 'committed-notif' });
      expect(mockRealtime.emitToUser).toHaveBeenCalledWith(
        'user-3',
        'notification:new',
        { id: 'committed-notif' },
      );
    });

    it('presents explicit recipientUserId, lowercase type, isRead, relatedEntity, and real DB unreadCount in listForUser', async () => {
      mockPrisma.notification.findMany.mockResolvedValue([
        {
          id: 'n-1',
          userId: 'user-10',
          type: NotificationType.PAYMENT,
          title: 'Alert',
          message: 'Text',
          relatedEntity: 'Payment',
          relatedEntityId: 'pay-10',
          readAt: null,
          createdAt: new Date('2026-11-25T10:00:00.000Z'),
          deliveries: [],
        },
      ]);
      mockPrisma.notification.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1);

      const list = await service.listForUser('user-10', 1, 200);
      expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-10' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 100,
        }),
      );
      expect(list.unreadCount).toBe(1);
      expect(list.meta.limit).toBe(100);
      expect(list.items[0]).toEqual(
        expect.objectContaining({
          id: 'n-1',
          userId: 'user-10',
          recipientUserId: 'user-10',
          type: 'payment',
          isRead: false,
          relatedEntity: { type: 'Payment', id: 'pay-10' },
          relatedEntityId: 'pay-10',
          createdAt: '2026-11-25T10:00:00.000Z',
        }),
      );
    });

    it('safely maps legacy ANNOUNCEMENT notifications to lowercase system without failing and supports markUnread', async () => {
      const legacyRow = {
        id: 'legacy-ann-1',
        userId: 'user-10',
        type: NotificationType.ANNOUNCEMENT,
        title: 'Legacy Notice',
        message: 'Center announcement',
        relatedEntity: null,
        relatedEntityId: null,
        readAt: new Date('2026-11-25T11:00:00.000Z'),
        createdAt: new Date('2026-11-25T10:00:00.000Z'),
        deliveries: [],
      };
      mockPrisma.notification.findMany.mockResolvedValue([legacyRow]);
      mockPrisma.notification.count
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);
      mockPrisma.notification.findFirst.mockResolvedValue(legacyRow);
      mockPrisma.notification.update.mockResolvedValue({ ...legacyRow, readAt: null });

      const list = await service.listForUser('user-10', 1, 20);
      const single = await service.getOne('legacy-ann-1', 'user-10');
      const unread = await service.markUnread('legacy-ann-1', 'user-10');

      expect(list.unreadCount).toBe(0);
      expect(list.items[0]).toEqual(
        expect.objectContaining({
          type: 'system',
          isRead: true,
          relatedEntity: null,
          recipientUserId: 'user-10',
        }),
      );
      expect(single.type).toBe('system');
      expect(single.isRead).toBe(true);
      expect(unread.isRead).toBe(false);
      expect(unread.readAt).toBeNull();
    });

    it('reads and updates preferences without announcementInApp/announcementSms fields', async () => {
      mockPrisma.notificationPreference.upsert.mockResolvedValue({
        id: 'pref-1',
        userId: 'user-10',
        paymentInApp: true,
        paymentSms: true,
        debtInApp: true,
        debtSms: true,
        assessmentInApp: true,
        progressInApp: true,
        announcementInApp: true,
        announcementSms: false,
      });

      await service.preferences('user-10');
      expect(mockPrisma.notificationPreference.upsert).toHaveBeenCalledWith({
        where: { userId: 'user-10' },
        create: { userId: 'user-10' },
        update: {},
      });

      await service.updatePreferences('user-10', { paymentSms: false });
      expect(mockPrisma.notificationPreference.upsert).toHaveBeenLastCalledWith({
        where: { userId: 'user-10' },
        create: { userId: 'user-10', paymentSms: false },
        update: { paymentSms: false },
      });
    });
  });
});
