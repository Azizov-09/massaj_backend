import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { NotificationDeliveryStatus, OutboxStatus } from '@prisma/client';
import { redactErrorMessage } from '../../common/utils/redaction.util';
import { PrismaService } from '../../database/prisma.service';
import { HttpSmsProvider } from '../sms/http-sms.provider';
import { OutboxJob } from './outbox.service';

@Processor('outbox')
export class OutboxProcessor extends WorkerHost {
  private readonly logger = new Logger(OutboxProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: HttpSmsProvider,
  ) {
    super();
  }

  @OnWorkerEvent('error')
  onWorkerError(error: Error): void {
    this.logger.error(`BullMQ outbox worker error (non-fatal): ${redactErrorMessage(error)}`);
  }

  async process(job: Job<OutboxJob>): Promise<void> {
    const event = await this.prisma.outboxEvent.findUnique({ where: { id: job.data.eventId } });
    if (!event || event.status === OutboxStatus.PROCESSED) return;

    try {
      if (event.eventType !== 'SEND_SMS_NOTIFICATION') {
        throw new UnrecoverableError(`Unsupported outbox event type: ${event.eventType}`);
      }
      await this.sendSms(event.payload);
      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: { status: OutboxStatus.PROCESSED, processedAt: new Date(), lastError: null },
      });
    } catch (error) {
      const message = redactErrorMessage(error, 'Outbox processing failed');
      const permanent = error instanceof UnrecoverableError;
      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: permanent || job.attemptsMade >= 2 ? OutboxStatus.FAILED : OutboxStatus.PENDING,
          availableAt: new Date(Date.now() + 60_000),
          lastError: message,
        },
      });
      throw error;
    }
  }

  private async sendSms(payload: unknown): Promise<void> {
    if (!this.hasNotificationId(payload)) {
      throw new UnrecoverableError('Malformed SMS outbox payload');
    }
    const delivery = await this.prisma.notificationDelivery.findFirst({
      where: {
        notificationId: payload.notificationId,
        status: {
          in: [
            NotificationDeliveryStatus.PENDING,
            NotificationDeliveryStatus.PROCESSING,
            NotificationDeliveryStatus.FAILED,
          ],
        },
      },
      include: { notification: { include: { user: { select: { phone: true } } } } },
    });
    if (!delivery) return;

    await this.prisma.notificationDelivery.update({
      where: { id: delivery.id },
      data: {
        status: NotificationDeliveryStatus.PROCESSING,
        attemptCount: { increment: 1 },
        lastAttemptAt: new Date(),
        failedAt: null,
        failureReason: null,
      },
    });
    try {
      const result = await this.sms.send({
        phone: delivery.notification.user.phone,
        message: delivery.notification.message,
      });
      await this.prisma.notificationDelivery.update({
        where: { id: delivery.id },
        data: {
          status: NotificationDeliveryStatus.SENT,
          sentAt: new Date(),
          providerMessageId: result.providerMessageId,
        },
      });
    } catch (error) {
      await this.prisma.notificationDelivery.update({
        where: { id: delivery.id },
        data: {
          status: NotificationDeliveryStatus.FAILED,
          failedAt: new Date(),
          failureReason: redactErrorMessage(error, 'SMS delivery failed'),
        },
      });
      throw error;
    }
  }

  private hasNotificationId(payload: unknown): payload is { notificationId: string } {
    return (
      typeof payload === 'object' &&
      payload !== null &&
      'notificationId' in payload &&
      typeof payload.notificationId === 'string'
    );
  }
}
