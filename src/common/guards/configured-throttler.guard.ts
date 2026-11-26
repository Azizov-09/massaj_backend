import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerModuleOptions,
  ThrottlerRequest,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { AppConfiguration } from '../../config/configuration';
import { LOGIN_THROTTLE_KEY } from '../decorators/login-throttle.decorator';

@Injectable()
export class ConfiguredThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    @Optional() @Inject(ConfigService) private readonly config?: ConfigService<AppConfiguration>,
  ) {
    super(options, storageService, reflector);
  }

  protected override handleRequest(requestProps: ThrottlerRequest): Promise<boolean> {
    const isLoginRoute = this.reflector.getAllAndOverride<boolean>(LOGIN_THROTTLE_KEY, [
      requestProps.context.getHandler(),
      requestProps.context.getClass(),
    ]);
    if (!isLoginRoute || !this.config) {
      return super.handleRequest(requestProps);
    }

    const limit = this.config.get('throttle.loginLimit', { infer: true }) ?? requestProps.limit;
    const ttl = this.config.get('throttle.loginTtl', { infer: true }) ?? requestProps.ttl;
    return super.handleRequest({
      ...requestProps,
      limit,
      ttl,
      blockDuration: ttl,
    });
  }
}
