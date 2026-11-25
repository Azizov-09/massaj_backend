import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { IdempotencyStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { DomainErrorCode } from '../errors/domain-codes';
import {
  computeNormalizedRequestHash,
  isPrismaUniqueViolation,
  runSerializableTx,
} from './idempotency.util';

export interface IdempotencyExecutionResult<T> {
  response: T;
  resourceType: string;
  resourceId: string;
}

export interface ExecuteIdempotencyOptions<T> {
  scope: string;
  operationType: string;
  clientKey: string;
  normalizedPayload: unknown;
  /** Runs on EVERY attempt including replays so auth/role/access revocation cannot be bypassed. */
  authorize: () => Promise<void>;
  run: (tx: Prisma.TransactionClient, idempotencyOperationId: string) => Promise<IdempotencyExecutionResult<T>>;
}

@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  async execute<T>(
    options: ExecuteIdempotencyOptions<T>,
  ): Promise<{ response: T; replayed: boolean }> {
    const clientKey = options.clientKey?.trim();
    if (!clientKey || clientKey.length < 8 || clientKey.length > 255) {
      throw new BadRequestException({
        code: DomainErrorCode.IDEMPOTENCY_KEY_REQUIRED,
        message: "idempotencyKey 8..255 belgidan iborat bo'lishi shart",
      });
    }

    await options.authorize();
    const requestHash = computeNormalizedRequestHash(options.normalizedPayload);
    const keySelector = {
      scope_operationType_clientKey: {
        scope: options.scope,
        operationType: options.operationType,
        clientKey,
      },
    };

    try {
      return await runSerializableTx(this.prisma, async (tx) => {
        // Re-verify caller authorization on every serialized retry as well
        await options.authorize();

        const existing = await tx.idempotencyOperation.findUnique({ where: keySelector });
        if (existing) {
          return this.resolveExistingRecord<T>(existing, requestHash);
        }

        const operation = await tx.idempotencyOperation.create({
          data: {
            scope: options.scope,
            operationType: options.operationType,
            clientKey,
            requestHash,
            status: IdempotencyStatus.IN_PROGRESS,
          },
        });

        const outcome = await options.run(tx, operation.id);

        await tx.idempotencyOperation.update({
          where: { id: operation.id },
          data: {
            status: IdempotencyStatus.COMPLETED,
            resourceType: outcome.resourceType,
            resourceId: outcome.resourceId,
            result: outcome.response as Prisma.InputJsonValue,
          },
        });

        return { response: outcome.response, replayed: false };
      });
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        await options.authorize();
        const existing = await this.prisma.idempotencyOperation.findUnique({ where: keySelector });
        if (existing) {
          return this.resolveExistingRecord<T>(existing, requestHash);
        }
      }
      throw error;
    }
  }

  private resolveExistingRecord<T>(
    existing: {
      requestHash: string;
      status: IdempotencyStatus;
      result: Prisma.JsonValue | null;
    },
    requestHash: string,
  ): { response: T; replayed: true } {
    if (existing.requestHash !== requestHash) {
      throw new ConflictException({
        code: DomainErrorCode.IDEMPOTENCY_KEY_CONFLICT,
        message: "Ushbu idempotencyKey avval boshqa ma'lumotlar bilan ishlatilgan",
      });
    }
    if (existing.status === IdempotencyStatus.COMPLETED && existing.result !== null) {
      return { response: existing.result as T, replayed: true };
    }
    if (existing.status === IdempotencyStatus.IN_PROGRESS) {
      throw new ConflictException({
        code: DomainErrorCode.IDEMPOTENCY_IN_PROGRESS,
        message: "Amal hozir bajarilmoqda. Birozdan so'ng qayta urinib ko'ring",
      });
    }
    throw new ConflictException({
      code: DomainErrorCode.CONFLICT,
      message: "Ushbu idempotencyKey avval muvaffaqiyatsiz yakunlangan",
    });
  }
}
