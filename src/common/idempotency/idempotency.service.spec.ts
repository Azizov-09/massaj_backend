import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { IdempotencyStatus, PrismaClient } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { DomainErrorCode } from '../errors/domain-codes';
import { IdempotencyService } from './idempotency.service';
import { computeNormalizedRequestHash, runSerializableTx, stableSerialize } from './idempotency.util';

describe('IdempotencyService & util', () => {
  it('computes identical request hashes regardless of property insertion order', () => {
    const a = { childId: 'c1', workingDays: [1, 3, 5], startTime: null };
    const b = { startTime: null, childId: 'c1', workingDays: [1, 3, 5], extra: undefined };
    expect(stableSerialize(a)).toBe(stableSerialize(b));
    expect(computeNormalizedRequestHash(a)).toBe(computeNormalizedRequestHash(b));
    expect(computeNormalizedRequestHash({ ...a, totalSessions: 5 })).not.toBe(computeNormalizedRequestHash(a));
  });

  it('re-checks authorization on every replay and returns stored result when payload hash matches', async () => {
    const payload = { childId: 'c1', totalSessions: 10 };
    const hash = computeNormalizedRequestHash(payload);

    let authorized = true;
    const authorize = jest.fn(async () => {
      if (!authorized) {
        throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Revoked' });
      }
    });

    const tx = {
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue({
          requestHash: hash,
          status: IdempotencyStatus.COMPLETED,
          result: { id: 'asg-1', totalSessions: 10 },
        }),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;

    const service = new IdempotencyService(prisma);
    const res1 = await service.execute({
      scope: 'user:u1',
      operationType: 'CREATE_SERVICE_ASSIGNMENT',
      clientKey: 'key-12345678',
      normalizedPayload: payload,
      authorize,
      run: async () => {
        throw new Error('Should not execute business logic on replay');
      },
    });

    expect(res1).toEqual({ response: { id: 'asg-1', totalSessions: 10 }, replayed: true });
    expect(authorize).toHaveBeenCalledTimes(2);

    authorized = false;
    await expect(
      service.execute({
        scope: 'user:u1',
        operationType: 'CREATE_SERVICE_ASSIGNMENT',
        clientKey: 'key-12345678',
        normalizedPayload: payload,
        authorize,
        run: async () => ({ resourceType: 'X', resourceId: 'y', response: {} }),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws 409 Conflict when same idempotency key is reused with different body', async () => {
    const firstHash = computeNormalizedRequestHash({ childId: 'c1', totalSessions: 5 });
    const tx = {
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue({
          requestHash: firstHash,
          status: IdempotencyStatus.COMPLETED,
          result: { id: 'asg-1' },
        }),
      },
    };
    const prisma = {
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;

    const service = new IdempotencyService(prisma);
    await expect(
      service.execute({
        scope: 'user:u1',
        operationType: 'CREATE_SERVICE_ASSIGNMENT',
        clientKey: 'key-12345678',
        normalizedPayload: { childId: 'c1', totalSessions: 10 },
        authorize: async () => undefined,
        run: async () => ({ resourceType: 'X', resourceId: 'y', response: {} }),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('retries Serializable P2034/40P01 conflicts up to max 3 attempts with jitter backoff', async () => {
    let attempts = 0;
    const prisma = {
      $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error('could not serialize access'), { code: 'P2034' });
        }
        return cb({});
      }),
    } as unknown as PrismaClient;

    const result = await runSerializableTx(prisma, async () => 'ok');
    expect(result).toBe('ok');
    expect(attempts).toBe(3);

    attempts = 0;
    const alwaysFail = {
      $transaction: jest.fn(async () => {
        attempts += 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }),
    } as unknown as PrismaClient;
    await expect(runSerializableTx(alwaysFail, async () => 'ok')).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({
        code: DomainErrorCode.SERIALIZATION_RETRY_EXHAUSTED,
      }),
    });
    await expect(
      runSerializableTx(alwaysFail, async () => 'ok').catch((err) => {
        expect(err).toBeInstanceOf(ServiceUnavailableException);
        throw err;
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(attempts).toBe(6);
  });
});
