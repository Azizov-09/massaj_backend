// Owns a disposable loopback PostgreSQL cluster; never loads .env or production credentials.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('pg');

const root = path.resolve(__dirname, '..');
const requested = process.argv.slice(2);
const bins = process.env.MASSAJ_PG_BIN || (process.platform === 'win32' ? 'C:/Program Files/PostgreSQL/16/bin' : '/usr/lib/postgresql/16/bin');
const evidence = path.join(root, '.local-backups', `regression-${Date.now()}`);
const data = path.join(evidence, 'pgdata');
const password = randomBytes(24).toString('hex');
const pwfile = path.join(evidence, 'pg-password.local');
const results = [];
let started = false;
let env;
fs.mkdirSync(evidence, { recursive: true });
fs.writeFileSync(pwfile, password, { mode: 0o600 });

function run(label, executable, args, childEnv = env) {
  return new Promise((resolve, reject) => {
    const output = fs.openSync(path.join(evidence, `${label}.log`), 'w');
    const start = Date.now();
    const child = spawn(executable, args, { cwd: root, env: { ...(childEnv || process.env), MASSAJ_CONTRACT_EVIDENCE: path.join(evidence, `${label}-contracts.json`) }, windowsHide: true, stdio: ['ignore', output, output] });
    child.on('error', reject);
    child.on('close', code => {
      fs.closeSync(output);
      results.push({ label, code, milliseconds: Date.now() - start });
      fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2));
      console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${label} (${Math.round((Date.now() - start) / 1000)}s)`);
      resolve(code);
    });
  });
}

async function resetDatabase() {
  const admin = new Client({ host: '127.0.0.1', port: Number(env.MASSAJ_TEST_PG_PORT), user: 'p3b_tester', password, database: 'postgres' });
  await admin.connect();
  try {
    const actual = (await admin.query('SHOW data_directory')).rows[0].data_directory;
    if (path.resolve(actual).toLowerCase() !== path.resolve(data).toLowerCase()) throw new Error('Refusing database reset: cluster identity mismatch');
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='massaj_p3b_test' AND pid<>pg_backend_pid()");
    await admin.query('DROP DATABASE IF EXISTS massaj_p3b_test');
    await admin.query('CREATE DATABASE massaj_p3b_test');
  } finally { await admin.end(); }
  if (await run(`migrate-${results.length}`, process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'])) throw new Error('Migration failed; see local evidence');
}

async function main() {
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer(); server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const chosen = server.address().port; server.close(() => resolve(chosen)); });
  });
  const url = `postgresql://p3b_tester:${password}@127.0.0.1:${port}/massaj_p3b_test`;
  env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: url, TEST_DATABASE_URL: url,
    MASSAJ_TEST_PG_PORT: String(port), REDIS_URL: '', TEST_REDIS_URL: '', TEST_REDIS_DISABLED: 'true',
    OUTBOX_ENABLED: 'false', SOCKET_ENABLED: 'false', SMS_ENABLED: 'false', SWAGGER_ENABLED: 'false',
    JWT_ACCESS_SECRET: randomBytes(40).toString('hex'), JWT_REFRESH_SECRET: randomBytes(40).toString('hex'),
    JWT_ACCESS_EXPIRES_IN: '15m', JWT_REFRESH_EXPIRES_IN: '7d', FRONTEND_URL: 'http://localhost:5173',
    COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', COOKIE_DOMAIN: '', TRUST_PROXY: 'false',
    SUPER_ADMIN_PHONE: '+998900000001', SUPER_ADMIN_PASSWORD: 'IsolatedOwnerPassword123!', SUPER_ADMIN_FULL_NAME: 'Isolated owner',
    DB_POOL_LIMIT: '5', PRISMA_HIDE_UPDATE_MESSAGE: '1', PGOPTIONS: '',
    PRISMA_SCHEMA_ENGINE_BINARY: path.join(root, 'node_modules/@prisma/engines', process.platform === 'win32' ? 'schema-engine-windows.exe' : 'schema-engine'),
    MASSAJ_FINANCIAL_EVIDENCE: path.join(evidence, 'financial-scenarios.json'),
  };
  console.log(`Evidence: ${evidence}`);
  console.log(`Owned local test cluster: 127.0.0.1:${port}; no production configuration loaded.`);
  const ext = process.platform === 'win32' ? '.exe' : '';
  if (await run('pg-version', path.join(bins, 'postgres' + ext), ['--version'])) throw new Error('PostgreSQL 16 binaries required');
  if (!/\b16\./.test(fs.readFileSync(path.join(evidence, 'pg-version.log'), 'utf8'))) throw new Error('Only PostgreSQL 16 is accepted for this production regression');
  if (await run('initdb', path.join(bins, 'initdb' + ext), ['-D', data, '-U', 'p3b_tester', '--pwfile', pwfile, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C'])) throw new Error('initdb failed');
  if (await run('pg-start', path.join(bins, 'pg_ctl' + ext), ['-D', data, '-l', path.join(evidence, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -c shared_buffers=32MB -c max_connections=50`, '-w', 'start'])) throw new Error('PostgreSQL startup failed');
  started = true;
  const probe = new Client({ host: '127.0.0.1', port, user: 'p3b_tester', password, database: 'postgres' });
  await probe.connect();
  try {
    const version = (await probe.query('SHOW server_version')).rows[0].server_version;
    if (!version.startsWith('16.')) throw new Error('Unexpected PostgreSQL server version');
    fs.writeFileSync(path.join(evidence, 'postgres-version.json'), JSON.stringify({ version, port, host: '127.0.0.1' }, null, 2));
  } finally { await probe.end(); }
  const suites = fs.readdirSync(path.join(root, 'test')).filter(f => f.endsWith('.integration-spec.ts'));
  const stages = requested.length ? requested : ['unit', 'deploy-safety', ...suites, 'p9', 'migration', 'e2e'];
  for (const stage of stages) {
    if (stage === 'unit') {
      await run('unit', process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'jest.config.cjs', '--runInBand', '--coverage', '--json', '--outputFile', path.join(evidence, 'unit.json')]);
      continue;
    }
    if (stage === 'deploy-safety') {
      await run('deploy-safety', process.execPath, ['--test', 'test/deploy-backend-safe.test.cjs']);
      continue;
    }
    await resetDatabase();
    if (stage === 'benchmark') await run('benchmark', process.execPath, ['node_modules/ts-node/dist/bin.js', 'scripts/benchmark-p6-reads.ts']);
    else if (stage === 'migration') await run('legacy-migrations', process.execPath, ['--test', 'test/legacy-payment-migration.test.cjs']);
    else if (stage === 'p9') await run('pg-financial', process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'test/jest.p9a1-pg.config.cjs', '--runInBand', '--json', '--outputFile', path.join(evidence, 'pg-financial.json')]);
    else if (stage === 'e2e') {
      if (await run('seed', process.execPath, ['node_modules/ts-node/dist/bin.js', 'prisma/seed.ts'])) continue;
      await run('e2e', process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'test/jest-e2e.json', '--runInBand', '--json', '--outputFile', path.join(evidence, 'e2e.json')]);
    } else {
      if (!suites.includes(stage)) throw new Error('Unknown test stage');
      await run(stage.replace('.ts', ''), process.execPath, ['node_modules/jest/bin/jest.js', '--config', 'jest.integration.config.cjs', '--runInBand', '--runTestsByPath', `test/${stage}`, '--json', '--outputFile', path.join(evidence, stage + '.json')]);
    }
  }
}

main().catch(error => { console.error(error.message.replaceAll(password, '[redacted]')); process.exitCode = 1; })
  .finally(async () => {
    if (started) await run('pg-stop', path.join(bins, 'pg_ctl' + (process.platform === 'win32' ? '.exe' : '')), ['-D', data, '-m', 'fast', '-w', 'stop']);
    if (fs.existsSync(pwfile)) fs.unlinkSync(pwfile);
    if (results.some(r => r.code !== 0)) process.exitCode = 1;
  });
