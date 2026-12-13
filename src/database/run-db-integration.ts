import { spawnSync } from 'child_process';
import { join } from 'path';

export interface VerifiedIntegrationTarget {
  databaseUrl: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
}

export function assertP3bIntegrationDatabaseUrl(rawUrl: string | undefined): VerifiedIntegrationTarget {
  if (!rawUrl || rawUrl.trim().length === 0) {
    throw new Error('Fail-closed: inline DATABASE_URL is required (do not rely on .env files)');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Fail-closed: invalid DATABASE_URL syntax');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`Fail-closed: unsupported protocol ${parsed.protocol}`);
  }

  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 5432;
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const username = decodeURIComponent(parsed.username);
  const isolatedPort = process.env.MASSAJ_TEST_PG_PORT;
  const expectedPort = port === 5432 ? 5432 : Number(isolatedPort);
  if (port !== 5432 && (
    isolatedPort === undefined ||
    process.env.NODE_ENV !== 'test' || process.env.TEST_DATABASE_URL !== rawUrl.trim() ||
    !Number.isInteger(expectedPort) || expectedPort < 1024 || expectedPort > 65535
  )) throw new Error('Fail-closed: a separate local test port requires NODE_ENV=test and matching TEST_DATABASE_URL');

  if (
    host !== '127.0.0.1' ||
    port !== expectedPort ||
    databaseName !== 'massaj_p3b_test' ||
    username !== 'p3b_tester'
  ) {
    throw new Error(
      `Fail-closed: integration target mismatch. Expected user=p3b_tester, host=127.0.0.1, port=${expectedPort}, db=massaj_p3b_test; got user=${username}, host=${host}, port=${port}, db=${databaseName}`,
    );
  }

  return { databaseUrl: rawUrl.trim(), host, port, databaseName, username };
}

function main(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Fail-closed: DB integration suite is disabled in production');
  }

  const target = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
  process.stdout.write(
    `[test:integration] Verified target user=${target.username}, host=${target.host}, port=${target.port}, db=${target.databaseName} (Redis disabled)\n`,
  );

  // Force REDIS_URL empty (rather than deleting) so Nest ConfigModule/dotenv never loads .env REDIS_URL
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: target.databaseUrl,
    REDIS_URL: '',
  };

  const result = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules', 'jest', 'bin', 'jest.js'),
      '--config',
      './jest.integration.config.cjs',
      '--runInBand',
    ],
    { cwd: process.cwd(), env: childEnv, stdio: 'inherit' },
  );

  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Integration runner failed'}\n`);
    process.exitCode = 1;
  }
}
