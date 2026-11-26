import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorage } from '@nestjs/throttler';
import { LOGIN_THROTTLE_KEY } from '../decorators/login-throttle.decorator';
import { ConfiguredThrottlerGuard } from './configured-throttler.guard';

describe('ConfiguredThrottlerGuard', () => {
  it('applies ConfigService throttle.loginLimit/loginTtl on @LoginThrottle() routes', async () => {
    const storage: ThrottlerStorage = {
      increment: jest.fn().mockResolvedValue({
        totalHits: 1,
        timeToExpire: 60,
        isBlocked: false,
        timeToBlockExpire: 0,
      }),
    };
    const reflector = {
      getAllAndOverride: jest.fn((key: string) => key === LOGIN_THROTTLE_KEY),
    } as unknown as Reflector;
    const config = {
      get: jest.fn((key: string) => {
        if (key === 'throttle.loginLimit') return 3;
        if (key === 'throttle.loginTtl') return 30_000;
        return undefined;
      }),
    } as unknown as ConfigService<any>;

    const guard = new ConfiguredThrottlerGuard(
      [{ name: 'default', ttl: 60_000, limit: 100 }],
      storage,
      reflector,
      config,
    );
    await guard.onModuleInit();

    const handler = function loginHandler() {};
    class DummyController {}
    const req = { ip: '127.0.0.1', headers: {} };
    const res = { header: jest.fn() };
    const context = {
      getHandler: () => handler,
      getClass: () => DummyController,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;

    const allowed = await (guard as unknown as { handleRequest: (props: any) => Promise<boolean> }).handleRequest({
      context,
      limit: 100,
      ttl: 60_000,
      throttler: { name: 'default', ttl: 60_000, limit: 100 },
      blockDuration: 60_000,
      getTracker: async () => '127.0.0.1',
      generateKey: () => 'key-1',
    });

    expect(allowed).toBe(true);
    expect(storage.increment).toHaveBeenCalledWith('key-1', 30_000, 3, 30_000, 'default');
  });
});
