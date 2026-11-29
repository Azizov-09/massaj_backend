// Operator-only VPS orchestration. Never executed by the coding agent against production.
const assert = require('node:assert/strict');
const { mkdirSync, createReadStream, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { legacyGoalsFingerprint } = require('./lib/legacy-goals-fingerprint.cjs');

const root = '/var/www/massaj_backend_next';
const nextName = 'massaj-backend-next';
const localPort = '13000'; // Temporary loopback smoke; existing Nginx/port 3000 are not repointed.

function run(command, args, env = process.env, capture = false) {
  const result = spawnSync(command, args, { cwd: root, env,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`${command} failed; deployment stopped`);
  return result.stdout || '';
}

function postgresEnv(url) {
  return { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGCONNECT_TIMEOUT: '10',
    PGSSLMODE: url.searchParams.get('sslmode') || 'prefer' };
}

async function fingerprint(url) {
  const db = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 10000,
    options: '-c search_path=public,pg_catalog' });
  await db.connect();
  try {
    const hash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    const payments = hash((await db.query('SELECT * FROM "Payment" ORDER BY "id"')).rows);
    const ledger = hash((await db.query(`SELECT "id", "parentId", "childId", "type", "direction",
      "amount", "description", "idempotencyKey", "createdAt" FROM "Transaction" ORDER BY "id"`)).rows);
    const balances = hash((await db.query(`SELECT "parentId",
      SUM(CASE WHEN "direction"='IN' THEN "amount" ELSE -"amount" END)::text AS net
      FROM "Transaction" WHERE "type"<>'EXPENSE' GROUP BY "parentId" ORDER BY "parentId"`)).rows);
    const hasWallet = (await db.query(`SELECT to_regclass('"ParentWallet"') IS NOT NULL AS present`)).rows[0].present;
    const wallets = hash(hasWallet ? (await db.query('SELECT * FROM "ParentWallet" ORDER BY "id"')).rows : []);
    const goals = await legacyGoalsFingerprint(db);
    return { payments, ledger, balances, wallets, goals };
  } finally { await db.end(); }
}

async function main() {
  assert.equal(process.platform, 'linux', 'This command is for the named Ubuntu VPS only');
  assert.equal(process.getuid(), 0, 'Run as the specified VPS root operator');
  assert.equal(process.cwd(), root);
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.port || '5432', '5432');
  assert.equal(url.pathname, '/child_rehab_crm');
  assert.equal(url.searchParams.get('schema') || 'public', 'public');
  for (const binary of ['pg_dump', 'pg_restore', 'runuser', 'createdb', 'pm2', 'curl', 'ss']) {
    run('which', [binary], process.env, true);
  }
  const processes = JSON.parse(run('pm2', ['jlist'], process.env, true));
  const previous = processes.filter(p => ['massaj-backend', nextName].includes(p.name)
    && p.pm2_env.status === 'online').map(p => p.name);
  const existingNext = processes.find(p => p.name === nextName);
  if (existingNext && (existingNext.pm2_env.pm_exec_path !== `${root}/dist/main.js`
      || existingNext.pm2_env.pm_cwd !== root)) throw new Error('Existing next PM2 process has an unexpected path');
  let productionMigrationStarted = false;
  let nextStarted = false;
  try {
    // Drain writers BEFORE the final backup; production data is still unchanged.
    for (const name of previous) run('pm2', ['stop', name]);
    if (run('ss', ['-ltnH', `sport = :${localPort}`], process.env, true).trim()) {
      throw new Error('Temporary loopback smoke port is already occupied');
    }
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    const backupDir = `/var/backups/massaj/migration-fix-${stamp}-${process.pid}`;
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const backup = `${backupDir}/before.dump`;
    const pgEnv = postgresEnv(url);
    run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', backup], pgEnv);
    const backupHash = createHash('sha256');
    for await (const chunk of createReadStream(backup)) backupHash.update(chunk);
    const digest = backupHash.digest('hex');
    writeFileSync(`${backup}.sha256`, `${digest}  before.dump\n`, { mode: 0o600, flag: 'wx' });
    const before = await fingerprint(url);
    writeFileSync(`${backupDir}/financial-before.json`, JSON.stringify(before, null, 2), { mode: 0o600, flag: 'wx' });

    // A fresh database owned by the existing app role; never --clean, DROP or DELETE.
    const rehearsalName = `massaj_rehearsal_${stamp}_${process.pid}`;
    run('runuser', ['-u', 'postgres', '--', 'createdb', '--template=template0',
      '--owner', decodeURIComponent(url.username), rehearsalName], { ...process.env,
      PGHOST: '/var/run/postgresql', PGPORT: url.port || '5432', PGUSER: 'postgres',
      PGDATABASE: 'postgres', PGPASSWORD: '' });
    const rehearsal = new URL(url);
    rehearsal.pathname = `/${rehearsalName}`;
    run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', rehearsalName, backup], postgresEnv(rehearsal));
    assert.deepEqual(await fingerprint(rehearsal), before, 'Restored backup fingerprint differs');
    const repairArgs = dbName => ['scripts/deploy-legacy-payment-fix.cjs',
      `--confirm-db=${dbName}`, `--confirm-host=${url.hostname}`, '--apply', '--maintenance-confirmed'];
    run(process.execPath, repairArgs(rehearsalName), { ...process.env, DATABASE_URL: rehearsal.toString() });
    assert.deepEqual(await fingerprint(rehearsal), before, 'Rehearsal changed financial data');
    console.log('REHEARSAL_PASS: full chain recovered; receipts, ledger, wallets, balances and legacy Goals unchanged');
    assert.deepEqual(await fingerprint(url), before, 'Production changed during maintenance; take a new backup');

    // This is the FIRST production mutation and is unreachable before rehearsal PASS.
    productionMigrationStarted = true;
    run(process.execPath, repairArgs('child_rehab_crm'));
    assert.deepEqual(await fingerprint(url), before, 'Production financial fingerprint changed');
    const nextEnv = { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: localPort };
    if (existingNext) run('pm2', ['restart', nextName, '--update-env'], nextEnv);
    else run('pm2', ['start', 'dist/main.js', '--name', nextName, '--cwd', root, '--time'], nextEnv);
    nextStarted = true;
    for (const path of ['live', 'ready']) {
      run('curl', ['--fail', '--silent', '--show-error', '--retry', '30', '--retry-delay', '2',
        '--retry-connrefused', '--max-time', '5', `http://127.0.0.1:${localPort}/api/v1/health/${path}`]);
    }
    const listener = run('ss', ['-ltnH', `sport = :${localPort}`], process.env, true);
    assert.ok(listener.includes(`127.0.0.1:${localPort}`) && !listener.includes(`0.0.0.0:${localPort}`)
      && !listener.includes(`*:${localPort}`) && !listener.includes(`[::]:${localPort}`), 'API must listen only on loopback');
    run('pm2', ['save']);
    writeFileSync(`${backupDir}/result.json`, JSON.stringify({ status: 'PASS', rehearsalName,
      backupSha256: digest, fingerprint: before, api: `http://127.0.0.1:${localPort}`, nginxChanged: false }, null, 2),
    { mode: 0o600, flag: 'wx' });
    console.log(`DEPLOY_PASS: ${nextName} on loopback :${localPort}; backup/rehearsal retained at ${backupDir}`);
  } catch (error) {
    if (nextStarted) run('pm2', ['stop', nextName]);
    // A failed rehearsal leaves the production DB unchanged: restore prior service availability.
    // After production migrations start, NEVER restart an old-schema writer automatically.
    if (!productionMigrationStarted) for (const name of previous) run('pm2', ['restart', name]);
    throw error;
  }
}

if (require.main === module) main().catch(error => {
  const reason = String(error.message).replace(/postgres(?:ql)?:\/\/\S+/g, '[REDACTED_DB_URL]');
  console.error(`DEPLOY_BLOCKED: ${reason}. No automatic database rollback or cleanup was performed.`);
  process.exitCode = 1;
});
