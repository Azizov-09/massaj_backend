export interface RedisConnectionOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db: number;
  tls?: Record<string, never>;
}

export interface BullMqRedisOptions {
  connection: RedisConnectionOptions & {
    maxRetriesPerRequest: null;
    enableReadyCheck: true;
    retryStrategy: (times: number) => number | null;
  };
  prefix: string;
}

export function boundedRedisRetryStrategy(times: number, maxRetries = 10): number | null {
  if (times > maxRetries) {
    return null;
  }
  return Math.min(times * 200, 3000);
}

export function parseRedisConnectionOptions(redisUrl: string): RedisConnectionOptions {
  let url: URL;
  try {
    url = new URL(redisUrl);
  } catch {
    throw new Error('Invalid REDIS_URL');
  }

  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis URL protocol: ${url.protocol}`);
  }
  if (!url.hostname) {
    throw new Error('REDIS_URL hostname is required');
  }

  const port = url.port ? Number(url.port) : 6379;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid Redis port in REDIS_URL: ${url.port}`);
  }

  const pathname = url.pathname.replace(/^\/+/, '');
  let db = 0;
  if (pathname.length > 0) {
    if (!/^\d+$/.test(pathname)) {
      throw new Error(`Invalid Redis DB index in REDIS_URL pathname: ${url.pathname}`);
    }
    db = Number(pathname);
    if (!Number.isSafeInteger(db) || db < 0) {
      throw new Error(`Invalid Redis DB index in REDIS_URL pathname: ${url.pathname}`);
    }
  }

  return {
    host: url.hostname,
    port,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db,
    tls: url.protocol === 'rediss:' ? {} : undefined,
  };
}

export function buildBullMqConnectionConfig(redisUrl: string, prefix = 'massaj'): BullMqRedisOptions {
  const base = parseRedisConnectionOptions(redisUrl);
  const safePrefix = prefix.trim() || 'massaj';
  return {
    connection: {
      ...base,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      retryStrategy: (times: number) => boundedRedisRetryStrategy(times),
    },
    prefix: safePrefix,
  };
}

export function assertIsolatedBullMqRedisDb(
  bullMqRedisUrl: string,
  expectedTestDb = 15,
): RedisConnectionOptions {
  const connection = parseRedisConnectionOptions(bullMqRedisUrl);
  if (connection.db !== expectedTestDb) {
    throw new Error(
      `Isolated E2E guard failed: BullMQ connection db (${connection.db}) does not match expected test Redis db (${expectedTestDb})`,
    );
  }
  return connection;
}
