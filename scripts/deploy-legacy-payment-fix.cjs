// This CLI is prepared for an operator; the agent only runs it on the guarded local test DB.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');

const root = join(__dirname, '..');
const failedMigration = '20261018090000_restore_appointments_and_finance_integrity';
const repairMigration = '20261018085000_link_legacy_payment_transactions';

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
    if (failures.some(row => row.migration_name !== failedMigration
        || (row.logs && !row.logs.includes('current transaction is aborted')
          && !(row.logs.includes('23514') && row.logs.includes('Transaction_payment_shape_check'))))) {
      throw new Error('Unexpected failed migration; no history changes made');
    }
    if (failures.length) {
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
    const sql = readFileSync(join(root, 'prisma/migrations', repairMigration, 'migration.sql'), 'utf8');
    // Use the identical SQL inside an outer transaction; dry-run always rolls back.
    const body = sql.replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');
    try {
      await client.query('BEGIN');
      await client.query(body);
      if (failures.length) {
        // Some Prisma 6 failures leave logs NULL because PostgreSQL aborted the
        // explicit transaction. Prove the ENTIRE unchanged migration can replay
        // after the repair before resolving even that failed history record.
        const original = readFileSync(join(root, 'prisma/migrations', failedMigration, 'migration.sql'), 'utf8');
        await client.query(original.replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, ''));
      }
      await client.query('ROLLBACK');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(error.message?.startsWith('LEGACY_PAYMENT_LINK_BLOCKED:')
        ? error.message : 'Payment mapping preflight BLOCKED; no data or migration history changed');
    }
    console.log(JSON.stringify({ status: 'PREFLIGHT_PASS', paymentLedgerRows: before.total,
      missingLinks: before.missing, uniquelyRecoverable: before.missing, apply }));
    if (!apply) return;
    if (failures.length) prisma(['migrate', 'resolve', '--rolled-back', failedMigration], env);
    prisma(['migrate', 'deploy'], env);
    const remaining = (await client.query(`SELECT COUNT(*)::int AS count FROM "Transaction"
      WHERE "type" = 'PAYMENT' AND "paymentId" IS NULL`)).rows[0].count;
    if (remaining !== 0) throw new Error('Post-deploy payment link verification failed');
    console.log('MIGRATION_PASS: missing PAYMENT links = 0');
  } finally {
    await client.end();
  }
}

if (require.main === module) main().catch(error => {
  // Never print DATABASE_URL, credentials, row payloads or Prisma connection config.
  console.error(error.code ? `Deployment blocked (PostgreSQL ${error.code})` : error.message);
  process.exitCode = 1;
});
