import { InfrastructureModule } from './infrastructure.module';
import { OutboxProcessor } from './outbox/outbox.processor';
import { OutboxService } from './outbox/outbox.service';
import { RealtimeGateway } from './realtime/realtime.gateway';
import { RedisHealthService } from './redis/redis-health.service';
import { HttpSmsProvider } from './sms/http-sms.provider';

describe('InfrastructureModule dynamic Redis / optional mode', () => {
  it('omits Bull/Outbox/Realtime providers when REDIS_URL is absent so core API boots without Redis', () => {
    const mod = InfrastructureModule.forRoot({ redisUrl: undefined });

    expect(mod.global).toBe(true);
    expect(mod.providers).toEqual(expect.arrayContaining([RedisHealthService, HttpSmsProvider]));
    expect(mod.providers).not.toContain(OutboxService);
    expect(mod.providers).not.toContain(OutboxProcessor);
    expect(mod.providers).not.toContain(RealtimeGateway);
    expect(mod.exports).toEqual([RedisHealthService, HttpSmsProvider]);
  });

  it('registers Bull/Outbox/Realtime providers when REDIS_URL is configured', () => {
    const mod = InfrastructureModule.forRoot({
      redisUrl: 'redis://127.0.0.1:6379/15',
      outboxEnabled: true,
      socketEnabled: true,
    });

    expect(mod.providers).toEqual(
      expect.arrayContaining([
        RedisHealthService,
        HttpSmsProvider,
        OutboxService,
        OutboxProcessor,
        RealtimeGateway,
      ]),
    );
    expect(mod.exports).toEqual(
      expect.arrayContaining([RedisHealthService, HttpSmsProvider, RealtimeGateway]),
    );
    expect((mod.imports ?? []).length).toBeGreaterThan(1);
  });

  it('respects OUTBOX_ENABLED=false and SOCKET_ENABLED=false toggles even with REDIS_URL', () => {
    const mod = InfrastructureModule.forRoot({
      redisUrl: 'redis://127.0.0.1:6379/15',
      outboxEnabled: false,
      socketEnabled: false,
    });

    expect(mod.providers).toEqual([RedisHealthService, HttpSmsProvider]);
  });
});
