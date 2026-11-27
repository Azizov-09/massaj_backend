import { ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { DomainErrorCode } from '../errors/domain-codes';

const MAX_SERIALIZABLE_ATTEMPTS = 3;

function sleepWithJitter(attempt: number): Promise<void> {
  const backoff = Math.min(20 * 2 ** Math.max(0, attempt - 1), 80);
  const jitter = Math.floor(Math.random() * 25);
  return new Promise((resolve) => setTimeout(resolve, backoff + jitter));
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableSerialize(item))).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`;
}

export function computeNormalizedRequestHash(payload: unknown): string {
  return createHash('sha256').update(stableSerialize(payload)).digest('hex');
}

export function isPrismaUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; meta?: unknown };
  if (record.code === 'P2002') return true;
  const driverCode = (record.meta as { driverAdapterError?: { cause?: { code?: unknown } } } | undefined)
    ?.driverAdapterError?.cause?.code;
  return record.code === '23505' || driverCode === '23505';
}

export function isPrismaSerializationFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === 'P2034' || record.code === '40001' || record.code === '40P01') {
    return true;
  }
  return typeof record.message === 'string' && record.message.includes('could not serialize access');
}

export async function runSerializableTx<T>(
  prisma: PrismaClient,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  maxAttempts: number = MAX_SERIALIZABLE_ATTEMPTS,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await prisma.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5_000,
        timeout: 15_000,
      });
    } catch (error) {
      attempt += 1;
      if (!isPrismaSerializationFailure(error)) {
        throw error;
      }
      if (attempt >= maxAttempts) {
        throw new ServiceUnavailableException({
          code: DomainErrorCode.SERIALIZATION_RETRY_EXHAUSTED,
          message:
            "Parallel tranzaksiyalar ziddiyati tufayli amal vaqtincha rad etildi. Xuddi shu idempotencyKey bilan qayta urinib ko'ring",
        });
      }
      await sleepWithJitter(attempt);
    }
  }
}

export function walletLockKey(parentId: string): string {
  return `1_wallet:${parentId}`;
}

export function assignmentLockKey(assignmentId: string): string {
  return `2_assignment:${assignmentId}`;
}

export function appointmentLockKey(appointmentId: string): string {
  return `3_appointment:${appointmentId}`;
}

export function childLockKey(childId: string): string {
  return `4_child:${childId}`;
}

export function specialistLockKey(specialistId: string): string {
  return `5_specialist:${specialistId}`;
}

/**
 * Acquires PostgreSQL transaction-scoped advisory locks in deterministic sorted
 * codepoint order so concurrent requests touching overlapping actors never deadlock.
 */
export async function acquireCanonicalAdvisoryLocks(
  tx: Prisma.TransactionClient,
  rawKeys: readonly string[],
): Promise<void> {
  const uniqueSorted = [...new Set(rawKeys.filter((key) => key.length > 0))].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const key of uniqueSorted) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }
}
