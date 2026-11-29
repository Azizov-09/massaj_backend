import { resolveTrustProxySetting } from '../common/utils/http-config.util';

export interface AppConfiguration {
  nodeEnv: string;
  port: number;
  host: string;
  frontendUrl: string;
  trustProxy: boolean | number;
  requestBodyLimit: string;
  jwt: { accessSecret: string; refreshSecret: string; accessExpiresIn: string; refreshExpiresIn: string };
  cookies: { domain?: string; secure: boolean; sameSite: 'lax' | 'strict' | 'none' };
  redisUrl?: string;
  redisPrefix: string;
  features: {
    redisEnabled: boolean;
    outboxEnabled: boolean;
    socketEnabled: boolean;
    swaggerEnabled: boolean;
  };
  throttle: {
    ttl: number;
    limit: number;
    loginTtl: number;
    loginLimit: number;
  };
  sms: {
    enabled: boolean;
    timeoutMs: number;
    maxRetries: number;
    provider?: string;
    apiUrl?: string;
    apiKey?: string;
    sender?: string;
  };
  db: {
    connectTimeoutS: number;
    poolTimeoutS: number;
    poolLimit: number;
    statementTimeoutMs: number;
    txMaxWaitMs: number;
    txTimeoutMs: number;
  };
  assignment: {
    /** Hard upper cap for totalSessions / single assignment creation & total extended sessions (MAX_ASSIGNMENT_SESSIONS, default 100, range 1..365). */
    maxSessions: number;
  };
}

export default (): AppConfiguration => {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const isProd = nodeEnv === 'production';
  const redisUrl = process.env.REDIS_URL?.trim() || undefined;
  const redisEnabled = Boolean(redisUrl);
  const cookieSecure = isProd || process.env.COOKIE_SECURE === 'true';
  const rawSameSite = process.env.COOKIE_SAMESITE?.trim().toLowerCase();
  let cookieSameSite: 'lax' | 'strict' | 'none' = 'lax';
  if (rawSameSite === 'strict') {
    cookieSameSite = 'strict';
  } else if (rawSameSite === 'none') {
    if (!cookieSecure) {
      throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
    }
    cookieSameSite = 'none';
  }

  return {
    nodeEnv,
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST?.trim() || '0.0.0.0',
    frontendUrl: process.env.FRONTEND_URL ?? 'http://localhost:5173',
    trustProxy: resolveTrustProxySetting(process.env.TRUST_PROXY),
    requestBodyLimit: process.env.REQUEST_BODY_LIMIT?.trim() || '1mb',
    jwt: {
      accessSecret: process.env.JWT_ACCESS_SECRET ?? '',
      refreshSecret: process.env.JWT_REFRESH_SECRET ?? '',
      accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN ?? '15m',
      refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '7d',
    },
    cookies: {
      domain: process.env.COOKIE_DOMAIN || undefined,
      secure: cookieSecure,
      sameSite: cookieSameSite,
    },
    redisUrl,
    redisPrefix: process.env.REDIS_PREFIX?.trim() || 'massaj',
    features: {
      redisEnabled,
      outboxEnabled: redisEnabled && process.env.OUTBOX_ENABLED !== 'false',
      socketEnabled: redisEnabled && process.env.SOCKET_ENABLED !== 'false',
      swaggerEnabled: !isProd || process.env.SWAGGER_ENABLED === 'true',
    },
    throttle: {
      ttl: Number(process.env.THROTTLE_TTL ?? 60_000),
      limit: Number(process.env.THROTTLE_LIMIT ?? 100),
      loginTtl: Number(process.env.LOGIN_THROTTLE_TTL ?? 60_000),
      loginLimit: Number(process.env.LOGIN_THROTTLE_LIMIT ?? 5),
    },
    sms: {
      enabled: process.env.SMS_ENABLED === 'true',
      timeoutMs: Number(process.env.SMS_TIMEOUT_MS ?? 5000),
      maxRetries: Number(process.env.SMS_MAX_RETRIES ?? 2),
      provider: process.env.SMS_PROVIDER,
      apiUrl: process.env.SMS_API_URL,
      apiKey: process.env.SMS_API_KEY,
      sender: process.env.SMS_SENDER,
    },
    db: {
      connectTimeoutS: Number(process.env.DB_CONNECT_TIMEOUT_S ?? 10),
      poolTimeoutS: Number(process.env.DB_POOL_TIMEOUT_S ?? 10),
      poolLimit: Number(process.env.DB_POOL_LIMIT ?? 10),
      statementTimeoutMs: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 15000),
      txMaxWaitMs: Number(process.env.TX_MAX_WAIT_MS ?? 5000),
      txTimeoutMs: Number(process.env.TX_TIMEOUT_MS ?? 15000),
    },
    assignment: {
      maxSessions: Number(process.env.MAX_ASSIGNMENT_SESSIONS ?? 100),
    },
  };
};
