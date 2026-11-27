import { ServiceUnavailableException } from '@nestjs/common';
import { DatabaseHealthService } from '../../database/database-health.service';
import { RedisHealthService } from '../../infrastructure/redis/redis-health.service';
import { HealthController } from './health.controller';

describe('HealthController Liveness & Optional-Redis Readiness', () => {
  function makeController(opts: {
    dbUp: boolean;
    unfinishedCount?: number;
    migrationsHealthy?: boolean;
    redisStatus?: 'up' | 'down' | 'disabled';
  }) {
    const database = {
      isConnected: jest.fn().mockResolvedValue(opts.dbUp),
      getMigrationStatus: jest.fn().mockResolvedValue({
        healthy: opts.migrationsHealthy ?? opts.dbUp,
        appliedCount: 16,
        unfinishedCount: opts.unfinishedCount ?? 0,
      }),
    };
    const redis = {
      checkHealth: jest.fn().mockResolvedValue({
        optional: true as const,
        enabled: opts.redisStatus !== 'disabled',
        connected: opts.redisStatus === 'up',
        status: opts.redisStatus ?? 'disabled',
      }),
    };
    return {
      controller: new HealthController(
        database as unknown as DatabaseHealthService,
        redis as unknown as RedisHealthService,
      ),
      database,
      redis,
    };
  }

  it('/health/live responds without calling database or Redis', () => {
    const { controller, database, redis } = makeController({ dbUp: false });
    const res = controller.live();
    expect(res.status).toBe('ok');
    expect(database.isConnected).not.toHaveBeenCalled();
    expect(redis.checkHealth).not.toHaveBeenCalled();
  });

  it('/health/ready succeeds when PostgreSQL + migrations are healthy even with Redis disabled or down', async () => {
    const disabled = makeController({ dbUp: true, redisStatus: 'disabled' });
    await expect(disabled.controller.ready()).resolves.toEqual(
      expect.objectContaining({
        status: 'ok',
        database: 'up',
        migrations: expect.objectContaining({ status: 'up', unfinishedCount: 0 }),
        redis: { optional: true, enabled: false, connected: false, status: 'disabled' },
      }),
    );

    const redisDown = makeController({ dbUp: true, redisStatus: 'down' });
    await expect(redisDown.controller.ready()).resolves.toEqual(
      expect.objectContaining({
        status: 'ok',
        database: 'up',
        redis: { optional: true, enabled: true, connected: false, status: 'down' },
      }),
    );
  });

  it('/health/ready fails with 503 when PostgreSQL is down or unfinished migrations exist', async () => {
    const dbDown = makeController({ dbUp: false, redisStatus: 'up' });
    await expect(dbDown.controller.ready()).rejects.toThrow(ServiceUnavailableException);

    const badMigrations = makeController({
      dbUp: true,
      migrationsHealthy: false,
      unfinishedCount: 1,
      redisStatus: 'up',
    });
    await expect(badMigrations.controller.ready()).rejects.toThrow(ServiceUnavailableException);
  });

  it('DatabaseHealthService detects unapplied pending migrations on disk vs _prisma_migrations', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        { migrationName: '20260101000000_first_only', finishedAt: new Date(), rolledBackAt: null },
      ]),
    };
    const health = new DatabaseHealthService(prisma as never);
    const status = await health.getMigrationStatus();
    expect(status.appliedCount).toBe(1);
    expect(status.pendingCount).toBeGreaterThan(0);
    expect(status.healthy).toBe(false);
  });
});
