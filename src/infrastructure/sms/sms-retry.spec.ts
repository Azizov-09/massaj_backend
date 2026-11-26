import { ConfigService } from '@nestjs/config';
import { NotificationDeliveryStatus, OutboxStatus } from '@prisma/client';
import { UnrecoverableError } from 'bullmq';
import { OutboxProcessor } from '../outbox/outbox.processor';
import { OutboxService } from '../outbox/outbox.service';
import { PrismaService } from '../../database/prisma.service';
import { HttpSmsProvider, classifySmsHttpStatus } from './http-sms.provider';

describe('SMS Delivery & Outbox Retry Policy', () => {
  let processor: OutboxProcessor;
  let mockPrisma: any;
  let mockSms: any;

  beforeEach(() => {
    mockPrisma = {
      outboxEvent: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      notificationDelivery: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
    };

    mockSms = {
      send: jest.fn(),
    };

    processor = new OutboxProcessor(
      mockPrisma as unknown as PrismaService,
      mockSms as unknown as HttpSmsProvider,
    );
  });

  it('marks SMS delivery as SENT and outbox as PROCESSED on successful delivery', async () => {
    const event = {
      id: 'event-1',
      eventType: 'SEND_SMS_NOTIFICATION',
      status: OutboxStatus.PENDING,
      payload: { notificationId: 'notif-1' },
    };
    mockPrisma.outboxEvent.findUnique.mockResolvedValue(event);

    const delivery = {
      id: 'del-1',
      notificationId: 'notif-1',
      status: NotificationDeliveryStatus.PENDING,
      notification: {
        message: 'Reminder SMS message',
        user: { phone: '+998901234567' },
      },
    };
    mockPrisma.notificationDelivery.findFirst.mockResolvedValue(delivery);
    mockSms.send.mockResolvedValue({ providerMessageId: 'prov-msg-999' });

    const job: any = { data: { eventId: 'event-1' }, attemptsMade: 0 };
    await processor.process(job);

    // Delivery updated to PROCESSING first, then SENT
    expect(mockPrisma.notificationDelivery.update).toHaveBeenCalledWith({
      where: { id: 'del-1' },
      data: expect.objectContaining({
        status: NotificationDeliveryStatus.SENT,
        providerMessageId: 'prov-msg-999',
      }),
    });

    // Outbox event updated to PROCESSED
    expect(mockPrisma.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: expect.objectContaining({
        status: OutboxStatus.PROCESSED,
      }),
    });
  });

  it('handles temporary failure with retry when attemptsMade < 2', async () => {
    const event = {
      id: 'event-2',
      eventType: 'SEND_SMS_NOTIFICATION',
      status: OutboxStatus.PENDING,
      payload: { notificationId: 'notif-2' },
    };
    mockPrisma.outboxEvent.findUnique.mockResolvedValue(event);

    const delivery = {
      id: 'del-2',
      notificationId: 'notif-2',
      status: NotificationDeliveryStatus.PENDING,
      notification: {
        message: 'Payment received SMS',
        user: { phone: '+998901234567' },
      },
    };
    mockPrisma.notificationDelivery.findFirst.mockResolvedValue(delivery);
    mockSms.send.mockRejectedValue(new Error('Network timeout'));

    const job: any = { data: { eventId: 'event-2' }, attemptsMade: 1 };

    await expect(processor.process(job)).rejects.toThrow('Network timeout');

    // Outbox event status remains PENDING for next attempt with backoff
    expect(mockPrisma.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'event-2' },
      data: expect.objectContaining({
        status: OutboxStatus.PENDING,
        lastError: 'Network timeout',
      }),
    });
  });

  it('marks outbox event as FAILED after max retry threshold (attemptsMade >= 2)', async () => {
    const event = {
      id: 'event-3',
      eventType: 'SEND_SMS_NOTIFICATION',
      status: OutboxStatus.PENDING,
      payload: { notificationId: 'notif-3' },
    };
    mockPrisma.outboxEvent.findUnique.mockResolvedValue(event);

    const delivery = {
      id: 'del-3',
      notificationId: 'notif-3',
      status: NotificationDeliveryStatus.PENDING,
      notification: {
        message: 'Debt alert SMS',
        user: { phone: '+998901234567' },
      },
    };
    mockPrisma.notificationDelivery.findFirst.mockResolvedValue(delivery);
    mockSms.send.mockRejectedValue(new Error('Provider 500 error'));

    const job: any = { data: { eventId: 'event-3' }, attemptsMade: 2 };

    await expect(processor.process(job)).rejects.toThrow('Provider 500 error');

    // Marked as FAILED permanently so worker stops retrying endlessly
    expect(mockPrisma.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'event-3' },
      data: expect.objectContaining({
        status: OutboxStatus.FAILED,
        lastError: 'Provider 500 error',
      }),
    });
  });

  it('rejects unsupported event types instead of silently marking them processed', async () => {
    mockPrisma.outboxEvent.findUnique.mockResolvedValue({
      id: 'event-unsupported',
      eventType: 'ANNOUNCEMENT_PUBLISHED',
      status: OutboxStatus.PENDING,
      payload: {},
    });

    const job: any = { data: { eventId: 'event-unsupported' }, attemptsMade: 2 };
    await expect(processor.process(job)).rejects.toThrow(
      'Unsupported outbox event type: ANNOUNCEMENT_PUBLISHED',
    );
    expect(mockPrisma.outboxEvent.update).toHaveBeenCalledWith({
      where: { id: 'event-unsupported' },
      data: expect.objectContaining({
        status: OutboxStatus.FAILED,
        lastError: 'Unsupported outbox event type: ANNOUNCEMENT_PUBLISHED',
      }),
    });
  });
});

describe('HttpSmsProvider timeouts, classification, retries & secret redaction', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function makeProvider(maxRetries = 1) {
    const config = {
      getOrThrow: jest.fn((key: string) => {
        if (key === 'sms.apiUrl') return 'https://sms.example.local/send';
        if (key === 'sms.apiKey') return 'top-secret-sms-key-999';
        if (key === 'sms.sender') return 'MASSAJ';
        return '';
      }),
      get: jest.fn((key: string) => {
        if (key === 'sms.timeoutMs') return 2500;
        if (key === 'sms.maxRetries') return maxRetries;
        return undefined;
      }),
    };
    return new HttpSmsProvider(config as unknown as ConfigService<any>);
  }

  it('classifies HTTP 408/429/5xx as retryable and 400/401/403/422 as permanent', () => {
    expect(classifySmsHttpStatus(408).retryable).toBe(true);
    expect(classifySmsHttpStatus(429).retryable).toBe(true);
    expect(classifySmsHttpStatus(503).retryable).toBe(true);
    expect(classifySmsHttpStatus(400).retryable).toBe(false);
    expect(classifySmsHttpStatus(401).retryable).toBe(false);
    expect(classifySmsHttpStatus(422).retryable).toBe(false);
  });

  it('passes AbortSignal timeout and retries transient 503 responses to succeed', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ messageId: 'prov-ok-1' }),
      });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = makeProvider(1);
    const result = await provider.send({ phone: '+998901234567', message: 'Salom' });

    expect(result).toEqual({ providerMessageId: 'prov-ok-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, reqInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(reqInit.signal).toBeInstanceOf(AbortSignal);
  });

  it('throws UnrecoverableError immediately on permanent 400 without retrying and redacts leaked secrets', async () => {
    const permanentFetch = jest.fn().mockResolvedValue({ ok: false, status: 400 });
    globalThis.fetch = permanentFetch as unknown as typeof fetch;
    const provider = makeProvider(2);

    await expect(provider.send({ phone: '+998901234567', message: 'Test' })).rejects.toThrow(
      UnrecoverableError,
    );
    expect(permanentFetch).toHaveBeenCalledTimes(1);

    const leakyFetch = jest
      .fn()
      .mockRejectedValue(new Error('connect failed with apiKey=top-secret-sms-key-999'));
    globalThis.fetch = leakyFetch as unknown as typeof fetch;
    const zeroRetryProvider = makeProvider(0);

    await expect(
      zeroRetryProvider.send({ phone: '+998901234567', message: 'Test' }),
    ).rejects.toThrow('SMS transient transport error');
    try {
      await zeroRetryProvider.send({ phone: '+998901234567', message: 'Test' });
      throw new Error('Expected failure');
    } catch (err) {
      expect((err as Error).message).not.toContain('top-secret-sms-key-999');
      expect((err as Error).message).toContain('[REDACTED]');
    }
  });
});

describe('OutboxService stale recovery and skip-locked batch dispatch', () => {
  it('recovers stale retryable PROCESSING rows, marks exhausted rows FAILED, and enqueues claimed events', async () => {
    const prisma: any = {
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
      outboxEvent: {
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 2 }),
        update: jest.fn().mockResolvedValue({}),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'evt-1' }]),
    };
    const queue: any = { add: jest.fn().mockResolvedValue(undefined) };
    const service = new OutboxService(prisma as PrismaService, queue);

    const summary = await service.dispatchPending(new Date('2026-11-25T10:00:00.000Z'));

    expect(summary).toEqual({
      exhausted: 1,
      recovered: 2,
      claimed: 1,
      enqueued: 1,
    });
    expect(queue.add).toHaveBeenCalledWith(
      'dispatch',
      { eventId: 'evt-1' },
      expect.objectContaining({ jobId: 'evt-1', attempts: 3 }),
    );
  });
});
