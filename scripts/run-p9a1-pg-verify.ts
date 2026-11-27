import { spawnSync } from 'child_process';
import { join } from 'path';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';

function main(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Fail-closed: P9a.1 DB verification suite is disabled in production');
  }

  const target = assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
  process.stdout.write(
    `[p9a1-pg-verify] Verified target user=${target.username}, host=${target.host}, port=${target.port}, db=${target.databaseName} (password redacted, Redis disabled, non-destructive)\n`,
  );

  // Force REDIS_URL empty & disable SMS/throttle noise; non-destructive isolated run against massaj_p3b_test.
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: target.databaseUrl,
    REDIS_URL: '',
    SMS_ENABLED: 'false',
  };

  const result = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules', 'jest', 'bin', 'jest.js'),
      '--config',
      './test/jest.p9a1-pg.config.cjs',
      '--runInBand',
      '--verbose',
      '--no-coverage',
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
    process.stderr.write(
      `${error instanceof Error ? error.message : 'P9a.1 PG verification runner failed'}\n`,
    );
    process.exitCode = 1;
  }
}
