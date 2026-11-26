import { SetMetadata } from '@nestjs/common';

export const LOGIN_THROTTLE_KEY = 'IS_LOGIN_THROTTLE';

/**
 * Marks an endpoint to use the validated LOGIN_THROTTLE_LIMIT / LOGIN_THROTTLE_TTL
 * settings resolved by ConfigService rather than reading process.env at decorator evaluation time.
 */
export const LoginThrottle = () => SetMetadata(LOGIN_THROTTLE_KEY, true);
