import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Cron } from '@nestjs/schedule';
import { OutboxStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { redactErrorMessage } from '../../common/utils/redaction.util';

export interface OutboxJob {
  eventId: string;
}

export const MAX_OUTBOX_ATTEMPTS = 5;
export const STALE_PROCESSING_AGE_MS = 5 * 60_000;

@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue('outbox') private readonly queue: Queue<OutboxJob>,
  ) {}

  @Cron('* * * * *')
  async dispatchPending(now: Date = new Date()): Promise<{
    recovered: number;
    exhausted: number;
    claimed: number;
    enqueued: number;
  }> {
    const staleBefore = new Date(now.getTime() - STALE_PROCESSING_AGE_MS);

    // Move stale exhausted rows permanently to FAILED; recover stale retryable rows to PENDING.
    const [exhaustedRes, recoveredRes] = await this.prisma.$transaction([
      this.prisma.outboxEvent.updateMany({
        where: {
          status: OutboxStatus.PROCESSING,
          updatedAt: { lt: staleBefore },
          attemptCount: { gte: MAX_OUTBOX_ATTEMPTS },
        },
        data: {
          status: OutboxStatus.FAILED,
          lastError: 'Max outbox attempts exhausted after stale processing recovery',
        },
      }),
      this.prisma.outboxEvent.updateMany({
        where: {
          status: OutboxStatus.PROCESSING,
          updatedAt: { lt: staleBefore },
          attemptCount: { lt: MAX_OUTBOX_ATTEMPTS },
        },
        data: {
          status: OutboxStatus.PENDING,
          availableAt: now,
          lastError: 'Recovered stale processing claim',
        },
      }),
    ]);

    // Atomically claim a disjoint batch using FOR UPDATE SKIP LOCKED so parallel dispatchers never collide.
    const nowUtc = Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')`;
    const claimedRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH picked AS (
        SELECT "id"
        FROM "OutboxEvent"
        WHERE "status" = 'PENDING'
          AND "availableAt" <= ${nowUtc}
          AND "attemptCount" < ${MAX_OUTBOX_ATTEMPTS}
        ORDER BY "createdAt" ASC, "id" ASC
        LIMIT 100
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "OutboxEvent" o
      SET
        "status" = 'PROCESSING',
        "attemptCount" = o."attemptCount" + 1,
        "updatedAt" = ${nowUtc}
      FROM picked
      WHERE o."id" = picked."id"
      RETURNING o."id"
    `);

    let enqueued = 0;
    for (const row of claimedRows) {
      try {
        await this.queue.add(
          'dispatch',
          { eventId: row.id },
          {
            jobId: row.id,
            attempts: 3,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: 500,
            removeOnFail: 1000,
          },
        );
        enqueued += 1;
      } catch (error) {
        const safeErr = redactErrorMessage(error, 'Queue unavailable');
        this.logger.warn(`Outbox queue unavailable for ${row.id}: ${safeErr}`);
        await this.prisma.outboxEvent.update({
          where: { id: row.id },
          data: {
            status: OutboxStatus.PENDING,
            availableAt: new Date(now.getTime() + 60_000),
            lastError: safeErr,
          },
        });
      }
    }

    return {
      recovered: recoveredRes.count,
      exhausted: exhaustedRes.count,
      claimed: claimedRows.length,
      enqueued,
    };
  }
}
