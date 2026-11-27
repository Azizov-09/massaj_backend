import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { DatabaseHealthService } from '../../database/database-health.service';
import { RedisHealthService } from '../../infrastructure/redis/redis-health.service';

@ApiTags('Health Probes')
@Controller('health')
export class HealthController {
  constructor(
    private readonly database: DatabaseHealthService,
    private readonly redis: RedisHealthService,
  ) {}

  @Public()
  @Get('live')
  @ApiOperation({
    summary: 'Process Liveness Probe',
    description: 'Confirms Node.js event loop and HTTP server process are alive without external DB/Redis calls.',
  })
  @ApiResponse({ status: 200, description: 'Process is alive.' })
  live() {
    return {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get('ready')
  @ApiOperation({
    summary: 'System Readiness Probe',
    description:
      'Checks PostgreSQL connectivity and Prisma migration integrity. Redis is checked only when configured and marked optional so core API readiness is unaffected.',
  })
  @ApiResponse({ status: 200, description: 'Core API dependencies ready (PostgreSQL and migrations healthy).' })
  @ApiResponse({ status: 503, description: 'Database unreachable or pending/failed migrations detected.' })
  async ready() {
    const [dbUp, migrations, redis] = await Promise.all([
      this.database.isConnected(),
      this.database.getMigrationStatus(),
      this.redis.checkHealth(),
    ]);

    const payload = {
      status: dbUp && migrations.healthy ? 'ok' : 'error',
      database: dbUp ? 'up' : 'down',
      migrations: {
        status: migrations.healthy ? 'up' : 'error',
        appliedCount: migrations.appliedCount,
        unfinishedCount: migrations.unfinishedCount,
        pendingCount: migrations.pendingCount ?? 0,
      },
      redis,
      timestamp: new Date().toISOString(),
    };

    if (!dbUp || !migrations.healthy) {
      throw new ServiceUnavailableException(payload);
    }

    return payload;
  }

  @Public()
  @Get()
  @ApiOperation({
    summary: 'Default Health Probe (delegates to readiness)',
    description: 'Checks PostgreSQL & migration readiness; optional Redis never fails core readiness.',
  })
  @ApiResponse({ status: 200, description: 'System operational.' })
  @ApiResponse({ status: 503, description: 'Core database dependency is unavailable.' })
  check() {
    return this.ready();
  }
}
