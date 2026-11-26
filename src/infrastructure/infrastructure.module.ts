import { DynamicModule, Global, Logger, Module, Provider } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AppConfiguration } from '../config/configuration';
import { PrismaModule } from '../database/prisma.module';
import { redactErrorMessage } from '../common/utils/redaction.util';
import { OutboxProcessor } from './outbox/outbox.processor';
import { OutboxService } from './outbox/outbox.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { buildBullMqConnectionConfig } from './redis/redis-config.util';
import { RedisHealthService } from './redis/redis-health.service';
import { HttpSmsProvider } from './sms/http-sms.provider';

export interface InfrastructureModuleOptions {
  redisUrl?: string;
  redisPrefix?: string;
  outboxEnabled?: boolean;
  socketEnabled?: boolean;
}

@Global()
@Module({})
export class InfrastructureModule {
  private static readonly logger = new Logger(InfrastructureModule.name);

  static forRoot(options?: InfrastructureModuleOptions): DynamicModule {
    const rawRedisUrl =
      options && 'redisUrl' in options ? options.redisUrl : process.env.REDIS_URL;
    const redisUrl = typeof rawRedisUrl === 'string' && rawRedisUrl.trim().length > 0 ? rawRedisUrl.trim() : undefined;
    const redisEnabled = Boolean(redisUrl);

    const outboxEnabled =
      redisEnabled &&
      (options?.outboxEnabled ?? process.env.OUTBOX_ENABLED !== 'false');
    const socketEnabled =
      redisEnabled &&
      (options?.socketEnabled ?? process.env.SOCKET_ENABLED !== 'false');

    const imports: NonNullable<DynamicModule['imports']> = [PrismaModule];
    const providers: Provider[] = [RedisHealthService, HttpSmsProvider];
    const exportsList: NonNullable<DynamicModule['exports']> = [RedisHealthService, HttpSmsProvider];

    if (redisEnabled && redisUrl) {
      if (outboxEnabled) {
        imports.push(
          BullModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService<AppConfiguration>) => {
              const cfgRedisUrl = config.get('redisUrl', { infer: true }) ?? redisUrl;
              const prefix = config.get('redisPrefix', { infer: true }) ?? options?.redisPrefix ?? 'massaj';
              const bullConfig = buildBullMqConnectionConfig(cfgRedisUrl, prefix);
              return {
                connection: {
                  ...bullConfig.connection,
                  reconnectOnError: (err: Error) => {
                    InfrastructureModule.logger.warn(
                      `BullMQ Redis connection error (bounded retry): ${redactErrorMessage(err)}`,
                    );
                    return true;
                  },
                },
                prefix: bullConfig.prefix,
              };
            },
          }),
          BullModule.registerQueue({ name: 'outbox' }),
        );
        providers.push(OutboxService, OutboxProcessor);
      }

      if (socketEnabled) {
        imports.push(
          JwtModule.registerAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService<AppConfiguration>) => ({
              secret: config.getOrThrow('jwt.accessSecret', { infer: true }),
              signOptions: { algorithm: 'HS256' },
              verifyOptions: { algorithms: ['HS256'] },
            }),
          }),
        );
        providers.push(RealtimeGateway);
        exportsList.push(RealtimeGateway);
      }
    }

    return {
      module: InfrastructureModule,
      global: true,
      imports,
      providers,
      exports: exportsList,
    };
  }
}
