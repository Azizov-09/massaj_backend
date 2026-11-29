// This CLI is prepared for an operator; the agent only runs it on the guarded local test DB.
const { readFileSync, readdirSync } = require('node:fs');
const { deepStrictEqual } = require('node:assert');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { legacyGoalsFingerprint } = require('./lib/legacy-goals-fingerprint.cjs');

const root = join(__dirname, '..');
const failedMigration = '20261018090000_restore_appointments_and_finance_integrity';
const repairMigration = '20261018085000_link_legacy_payment_transactions';
const goalsMigration = '20261018091000_remove_goals';
const preserveGoalsMigration = '20261018090500_preserve_legacy_goals';
const migrationBody = name => readFileSync(join(root, 'prisma/migrations', name, 'migration.sql'), 'utf8')
  .replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');

async function reportFirstSqlError(client) {
  const failure = (await client.query(`SELECT migration_name FROM "_prisma_migrations"
    WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY started_at LIMIT 1`)).rows[0];
  if (!failure || !readdirSync(join(root, 'prisma/migrations')).includes(failure.migration_name)) return;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(migrationBody(failure.migration_name));
  } catch (error) {
    // Only SQLSTATE, migration name and first message; never DETAIL, rows or credentials.
    console.error(`FIRST_SQL_ERROR migration=${failure.migration_name} code=${error.code || 'unknown'} message=${error.message}`);
  } finally { await client.query('ROLLBACK'); }
}

function prisma(args, env) {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/prisma/build/index.js'), ...args], {
    cwd: root, env, stdio: 'inherit',
  });
  if (result.error || result.status !== 0) throw new Error('Prisma command failed; deployment stopped');
}

async function main() {
  // The operator supplies the prepared environment (e.g. node --env-file=.env).
  // Never fall back to a different local .env database during regression tests.
  const env = { ...process.env };
  let target;
  try { target = new URL(env.DATABASE_URL); }
  catch { throw new Error('A valid DATABASE_URL is required'); }
  if (!['postgres:', 'postgresql:'].includes(target.protocol)) throw new Error('PostgreSQL is required');
  const flags = new Set(process.argv.slice(2));
  if (!flags.has(`--confirm-db=${decodeURIComponent(target.pathname.slice(1))}`)
      || !flags.has(`--confirm-host=${target.hostname}`)) {
    throw new Error('Exact --confirm-db and --confirm-host are required; no connection made');
  }
  const apply = flags.has('--apply');
  if (apply && !flags.has('--maintenance-confirmed')) throw new Error('Stop all writers before --apply');

  const schema = target.searchParams.get('schema') || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Unsupported schema identifier');
  const client = new Client({ connectionString: target.toString(), connectionTimeoutMillis: 10000,
    options: `-c search_path=${schema},pg_catalog` });
  await client.connect();
  try {
    const identity = (await client.query('SELECT current_database() AS db, current_schema() AS schema')).rows[0];
    if (identity.db !== decodeURIComponent(target.pathname.slice(1))
        || identity.schema !== (target.searchParams.get('schema') || 'public')) {
      throw new Error('Database/schema identity mismatch');
    }
    const lock = await client.query("SELECT pg_try_advisory_lock(hashtext('massaj-legacy-payment-deploy')) AS locked");
    if (!lock.rows[0].locked) throw new Error('Another payment migration deployment is running');
    const failures = (await client.query(`SELECT migration_name, logs FROM "_prisma_migrations"
      WHERE finished_at IS NULL AND rolled_back_at IS NULL`)).rows;
    if (failures.some(row => ![failedMigration, goalsMigration].includes(row.migration_name)
        || (row.logs && !row.logs.includes('current transaction is aborted')
          && !row.logs.includes('Goals removal blocked:')
          && !(row.logs.includes('23514') && row.logs.includes('Transaction_payment_shape_check'))))) {
      await reportFirstSqlError(client);
      throw new Error('Unexpected failed migration; no history changes made');
    }
    if (failures.some(row => row.migration_name === failedMigration)) {
      // The original migration has BEGIN/COMMIT. Never mark partial DDL as rolled back.
      const remnants = (await client.query(`SELECT
        to_regclass('"Appointment"') IS NOT NULL
        OR to_regclass('"Transaction_payment_once_key"') IS NOT NULL
        OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
          AND table_name IN ('Attendance', 'Transaction') AND column_name = 'appointmentId')
        OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = current_schema()::regnamespace
          AND typname = 'AppointmentStatus') AS present`)).rows[0];
      if (remnants.present) throw new Error('Failed migration left DDL remnants; manual recovery required');
    }

    const before = (await client.query(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE "paymentId" IS NULL)::int AS missing
      FROM "Transaction" WHERE "type" = 'PAYMENT'`)).rows[0];
    const goalsBefore = await legacyGoalsFingerprint(client);
    // Use the identical SQL inside an outer transaction; dry-run always rolls back.
    try {
      await client.query('BEGIN');
      await client.query(migrationBody(repairMigration));
      if (failures.some(row => row.migration_name === failedMigration)) {
        // Some Prisma 6 failures leave logs NULL because PostgreSQL aborted the
        // explicit transaction. Prove the ENTIRE unchanged migration can replay
        // after the repair before resolving even that failed history record.
        await client.query(migrationBody(failedMigration));
      }
      await client.query(migrationBody(preserveGoalsMigration));
      if (failures.some(row => row.migration_name === goalsMigration)) await client.query(migrationBody(goalsMigration));
      deepStrictEqual(await legacyGoalsFingerprint(client), goalsBefore, 'Legacy Goal data must be preserved');
      await client.query('ROLLBACK');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(error.code || error.message?.startsWith('LEGACY_')
        ? `Migration preflight BLOCKED (${error.code || 'guard'}): ${error.message}`
        : 'Migration preflight BLOCKED; no data or migration history changed');
    }
    console.log(JSON.stringify({ status: 'PREFLIGHT_PASS', paymentLedgerRows: before.total,
      missingLinks: before.missing, uniquelyRecoverable: before.missing, legacyGoalsPreserved: goalsBefore.count, apply }));
    if (!apply) return;
    for (const name of new Set(failures.map(row => row.migration_name))) {
      prisma(['migrate', 'resolve', '--rolled-back', name], env);
    }
    try { prisma(['migrate', 'deploy'], env); }
    catch (error) { await reportFirstSqlError(client); throw error; }
    const remaining = (await client.query(`SELECT COUNT(*)::int AS count FROM "Transaction"
      WHERE "type" = 'PAYMENT' AND "paymentId" IS NULL`)).rows[0].count;
    if (remaining !== 0) throw new Error('Post-deploy payment link verification failed');
    deepStrictEqual(await legacyGoalsFingerprint(client), goalsBefore, 'Post-deploy legacy Goal data changed');
    console.log(`MIGRATION_PASS: missing PAYMENT links = 0; legacy Goal rows preserved = ${goalsBefore.count}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) main().catch(error => {
  // Never print DATABASE_URL, credentials, row payloads or Prisma connection config.
  console.error(error.code ? `Deployment blocked (PostgreSQL ${error.code})` : error.message);
  process.exitCode = 1;
});
