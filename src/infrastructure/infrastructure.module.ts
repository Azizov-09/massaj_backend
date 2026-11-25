import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AppConfiguration } from '../config/configuration';
import { PrismaModule } from '../database/prisma.module';
import { RedisHealthService } from './redis/redis-health.service';
import { HttpSmsProvider } from './sms/http-sms.provider';
import { OutboxProcessor } from './outbox/outbox.processor';
import { OutboxService } from './outbox/outbox.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { parseRedisConnectionOptions } from './redis/redis-config.util';

@Module({
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration>) => ({
        secret: config.getOrThrow('jwt.accessSecret', { infer: true }),
      }),
    }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration>) => ({
        connection: parseRedisConnectionOptions(
          config.getOrThrow('redisUrl', { infer: true }),
        ),
      }),
    }),
    BullModule.registerQueue({ name: 'outbox' }),
  ],
  providers: [
    RedisHealthService,
    HttpSmsProvider,
    OutboxService,
    OutboxProcessor,
    RealtimeGateway,
  ],
  exports: [RedisHealthService, RealtimeGateway],
})
export class InfrastructureModule {}
