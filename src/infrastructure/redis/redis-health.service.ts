import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AppConfiguration } from '../../config/configuration';
import { redactErrorMessage } from '../../common/utils/redaction.util';
import { parseRedisConnectionOptions } from './redis-config.util';

export interface RedisHealthReport {
  optional: true;
  enabled: boolean;
  connected: boolean;
  status: 'up' | 'down' | 'disabled';
}

@Injectable()
export class RedisHealthService {
  private readonly logger = new Logger(RedisHealthService.name);

  constructor(private readonly config: ConfigService<AppConfiguration>) {}

  isEnabled(): boolean {
    const raw = this.config.get('redisUrl', { infer: true });
    return typeof raw === 'string' && raw.trim().length > 0;
  }

  async checkHealth(): Promise<RedisHealthReport> {
    const redisUrl = this.config.get('redisUrl', { infer: true });
    if (!redisUrl || redisUrl.trim().length === 0) {
      return { optional: true, enabled: false, connected: false, status: 'disabled' };
    }

    const parsed = parseRedisConnectionOptions(redisUrl);
    const connection = new Redis({
      ...parsed,
      lazyConnect: true,
      connectTimeout: 1500,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    // Non-fatal error handler prevents uncaught EventEmitter errors from crashing the process.
    connection.on('error', (error: unknown) => {
      this.logger.warn(`Optional Redis health check error: ${redactErrorMessage(error)}`);
    });

    try {
      await connection.connect();
      const pong = await connection.ping();
      const connected = pong === 'PONG';
      return {
        optional: true,
        enabled: true,
        connected,
        status: connected ? 'up' : 'down',
      };
    } catch {
      return { optional: true, enabled: true, connected: false, status: 'down' };
    } finally {
      connection.disconnect();
    }
  }

  async isConnected(): Promise<boolean> {
    const report = await this.checkHealth();
    return report.connected;
  }
}
