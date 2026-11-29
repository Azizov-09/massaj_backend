const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { readFileSync, readdirSync, mkdirSync, copyFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join, resolve, sep } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');

const root = resolve(__dirname, '..');
const migrationRoot = join(root, 'prisma/migrations');
const repair = '20261018085000_link_legacy_payment_transactions';
const blocked = '20261018090000_restore_appointments_and_finance_integrity';
const migrations = readdirSync(migrationRoot).filter(name => /^\d{14}_/.test(name)).sort();
const oldMigrations = migrations.filter(name => name < repair);
const sql = name => readFileSync(join(migrationRoot, name, 'migration.sql'), 'utf8');
const body = text => text.replace(/^\s*(?:BEGIN|COMMIT);\s*$/gm, '');
let baseUrl, client, publicDigest;
const schema = `payment_link_${randomUUID().replaceAll('-', '')}`;

function guardedUrl() {
  let url;
  try { url = new URL(process.env.DATABASE_URL); } catch { throw new Error('Inline local test DATABASE_URL required'); }
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port || '5432', '5432');
  assert.equal(decodeURIComponent(url.username), 'p3b_tester');
  assert.equal(url.pathname, '/massaj_p3b_test');
  assert.notEqual((process.env.NODE_ENV || '').toLowerCase(), 'production');
  return url;
}

async function fingerprint(db) {
  const payments = (await db.query('SELECT * FROM "Payment" ORDER BY "id"')).rows;
  const ledger = (await db.query(`SELECT "id", "parentId", "childId", "type", "direction", "amount",
    "description", "idempotencyKey", "createdAt" FROM "Transaction" ORDER BY "id"`)).rows;
  const financial = (await db.query(`SELECT "parentId", SUM(CASE WHEN "direction" = 'IN' THEN "amount" ELSE -"amount" END)::text AS net
    FROM "Transaction" WHERE "type" <> 'EXPENSE' GROUP BY "parentId" ORDER BY "parentId"`)).rows;
  return createHash('sha256').update(JSON.stringify({ payments, ledger, financial })).digest('hex');
}

async function seed(db) {
  // Synthetic reproduction of the historical seeder: 52 receipts, 50 missing FKs, no keys.
  await db.query(`
    INSERT INTO "User" ("id", "fullName", "phone", "passwordHash", "role", "updatedAt")
      SELECT ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
        'Synthetic parent', '+99897' || lpad(i::text,7,'0'), 'not-a-login-hash', 'PARENT', now()
      FROM generate_series(1,52) i;
    INSERT INTO "Parent" ("id","userId","updatedAt") SELECT
      ('20000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      ('10000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid, now() FROM generate_series(1,52) i;
    INSERT INTO "Child" ("id","firstName","lastName","birthDate","gender","updatedAt") SELECT
      ('30000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      'Synthetic', i::text, '2020-01-01', 'MALE', now() FROM generate_series(1,52) i;
    INSERT INTO "ChildParent" ("id","childId","parentId","relationship","isPrimary") SELECT gen_random_uuid(),
      ('30000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      ('20000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid, 'parent', true FROM generate_series(1,52) i;
    INSERT INTO "Payment" ("id","parentId","childId","amount","method","paidAt") SELECT
      ('50000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      ('20000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      ('30000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,
      CASE i%3 WHEN 0 THEN 100000 WHEN 1 THEN 300000 ELSE 800000 END, 'CASH', now() - interval '5 days'
      FROM generate_series(1,52) i;
    INSERT INTO "Transaction" ("id","parentId","childId","paymentId","type","direction","amount","description")
      SELECT ('60000000-0000-4000-8000-' || lpad(row_number() OVER (ORDER BY "id")::text,12,'0'))::uuid,
        "parentId","childId", CASE WHEN "id"::text > '50000000-0000-4000-8000-000000000050' THEN "id" END,
        'PAYMENT', 'IN', "amount", 'Synthetic legacy payment' FROM "Payment";
    INSERT INTO "Transaction" ("id","parentId","childId","type","direction","amount","description")
      SELECT gen_random_uuid(), "parentId","childId", 'SESSION_CHARGE', 'OUT', 300000, 'Synthetic charge' FROM "Payment";
  `);
}

async function missing(db = client) {
  return (await db.query(`SELECT COUNT(*)::int AS n FROM "Transaction" WHERE "type"='PAYMENT' AND "paymentId" IS NULL`)).rows[0].n;
}

async function expectBlocked() {
  const before = await fingerprint(client);
  await client.query('SAVEPOINT failed_backfill');
  await assert.rejects(client.query(body(sql(repair))), /LEGACY_PAYMENT_LINK_BLOCKED/);
  await client.query('ROLLBACK TO SAVEPOINT failed_backfill');
  assert.equal(await fingerprint(client), before);
  assert.equal(await missing(), 50);
}

before(async () => {
  baseUrl = guardedUrl();
  client = new Client({ connectionString: baseUrl.toString() });
  await client.connect();
  const identity = (await client.query(`SELECT current_database() AS db, current_user AS usr,
    host(inet_server_addr()) AS host, inet_server_port() AS port`)).rows[0];
  assert.deepEqual(identity, { db: 'massaj_p3b_test', usr: 'p3b_tester', host: '127.0.0.1', port: 5432 });
  publicDigest = await fingerprint(client);
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.query(`SET search_path TO "${schema}", pg_catalog`);
  for (const name of oldMigrations) await client.query(sql(name));
});

beforeEach(async () => { await client.query('BEGIN'); await seed(client); });
afterEach(async () => { await client.query('ROLLBACK'); });
after(async () => {
  if (!client) return;
  await client.query('ROLLBACK');
  await client.query('SET search_path TO public, pg_catalog');
  assert.equal(await fingerprint(client), publicDigest, 'Existing public ledger must remain untouched');
  await client.end();
  // Isolated schema is retained; no DROP/DELETE/TRUNCATE touches the test DB.
});

test('reproduces PostgreSQL 23514 on the unmodified old-schema migration', async () => {
  assert.equal(await missing(), 50);
  await client.query('SAVEPOINT old_migration');
  await assert.rejects(client.query(body(sql(blocked))), error =>
    error.code === '23514' && error.constraint === 'Transaction_payment_shape_check');
  await client.query('ROLLBACK TO SAVEPOINT old_migration');
  assert.equal(await missing(), 50);
});

test('links exactly the 50 legacy rows, preserves receipts/ledger/net/debt, and enforces the original constraints', async () => {
  const before = await fingerprint(client);
  await client.query(body(sql(repair)));
  assert.equal(await missing(), 0);
  assert.equal(await fingerprint(client), before);
  assert.equal((await client.query(`SELECT COUNT(*)::int AS n FROM "Transaction" t JOIN "Payment" p ON p."id"=t."paymentId"
    WHERE t."type"='PAYMENT' AND t."parentId"=p."parentId" AND t."childId"=p."childId" AND t."amount"=p."amount"`)).rows[0].n, 52);
  await client.query(body(sql(blocked)));
  await client.query('SAVEPOINT bad_shape');
  await assert.rejects(client.query(`INSERT INTO "Transaction" ("id","type","direction","amount","description")
    VALUES (gen_random_uuid(),'PAYMENT','IN',1,'Synthetic invalid shape')`), { code: '23514' });
  await client.query('ROLLBACK TO SAVEPOINT bad_shape');
  await client.query('SAVEPOINT duplicate_receipt');
  await assert.rejects(client.query(`INSERT INTO "Transaction" ("id","parentId","childId","paymentId","type","direction","amount","description")
    SELECT gen_random_uuid(),"parentId","childId","paymentId","type","direction","amount","description"
    FROM "Transaction" WHERE "type"='PAYMENT' LIMIT 1`), { code: '23505' });
  await client.query('ROLLBACK TO SAVEPOINT duplicate_receipt');
});

test('is idempotent', async () => {
  await client.query(body(sql(repair)));
  // The production migration commits and drops this temp table between executions.
  await client.query('DROP TABLE pg_temp.legacy_payment_links');
  const before = (await client.query('SELECT * FROM "Transaction" ORDER BY "id"')).rows;
  await client.query(body(sql(repair)));
  assert.deepEqual((await client.query('SELECT * FROM "Transaction" ORDER BY "id"')).rows, before);
});

test('blocks ambiguous receipts without partially writing recoverable rows', async () => {
  await client.query(`INSERT INTO "Payment" ("id","parentId","childId","amount","method","paidAt")
    SELECT gen_random_uuid(),"parentId","childId","amount","method","paidAt" FROM "Payment" LIMIT 1`);
  await expectBlocked();
});

test('blocks ambiguous ledger pairs even if their dates differ', async () => {
  await client.query(`UPDATE "Transaction" SET "parentId"='20000000-0000-4000-8000-000000000001',
    "childId"='30000000-0000-4000-8000-000000000001', "amount"=300000, "createdAt"=now()-interval '1 year'
    WHERE "id"='60000000-0000-4000-8000-000000000002'`);
  await expectBlocked();
});

test('uses historical idempotency keys and the exact payment UUID fallback', async () => {
  await client.query(`UPDATE "Payment" SET "idempotencyKey"='original-key' WHERE "id"='50000000-0000-4000-8000-000000000001';
    UPDATE "Transaction" SET "idempotencyKey"='payment:original-key' WHERE "id"='60000000-0000-4000-8000-000000000001';
    UPDATE "Transaction" SET "idempotencyKey"='payment:50000000-0000-4000-8000-000000000002'
      WHERE "id"='60000000-0000-4000-8000-000000000002'`);
  await client.query(body(sql(repair)));
  assert.equal(await missing(), 0);
});

test('disambiguates equal financial tuples only when both historical keys agree', async () => {
  await client.query(`UPDATE "Payment" SET "idempotencyKey"='first' WHERE "id"='50000000-0000-4000-8000-000000000001';
    UPDATE "Transaction" SET "idempotencyKey"='payment:first' WHERE "id"='60000000-0000-4000-8000-000000000001';
    UPDATE "Payment" SET "parentId"='20000000-0000-4000-8000-000000000001',
      "childId"='30000000-0000-4000-8000-000000000001',"amount"=300000,"idempotencyKey"='second'
      WHERE "id"='50000000-0000-4000-8000-000000000002';
    UPDATE "Transaction" SET "parentId"='20000000-0000-4000-8000-000000000001',
      "childId"='30000000-0000-4000-8000-000000000001',"amount"=300000,"idempotencyKey"='payment:second'
      WHERE "id"='60000000-0000-4000-8000-000000000002'`);
  await client.query(body(sql(repair)));
  assert.equal(await missing(), 0);
  assert.equal((await client.query(`SELECT "paymentId"::text AS id FROM "Transaction"
    WHERE "id"='60000000-0000-4000-8000-000000000002'`)).rows[0].id, '50000000-0000-4000-8000-000000000002');
});

test('never assigns a receipt already claimed by another PAYMENT', async () => {
  await client.query(`UPDATE "Transaction" SET "parentId"='20000000-0000-4000-8000-000000000051',
    "childId"='30000000-0000-4000-8000-000000000051',"amount"=100000,
    "idempotencyKey"='payment:50000000-0000-4000-8000-000000000051'
    WHERE "id"='60000000-0000-4000-8000-000000000001'`);
  await expectBlocked();
});

for (const [label, statement] of [
  ['wrong direction', `UPDATE "Transaction" SET "direction"='OUT' WHERE "id"='60000000-0000-4000-8000-000000000001'`],
  ['wrong amount', `UPDATE "Transaction" SET "amount"=7 WHERE "id"='60000000-0000-4000-8000-000000000001'`],
  ['contradictory key', `UPDATE "Transaction" SET "idempotencyKey"='payment:unknown' WHERE "id"='60000000-0000-4000-8000-000000000001'`],
  ['inconsistent existing link', `UPDATE "Transaction" SET "paymentId"='50000000-0000-4000-8000-000000000001' WHERE "id"='60000000-0000-4000-8000-000000000052'`],
]) test(`blocks ${label}`, async () => { await client.query(statement); await expectBlocked(); });

test('rehearses actual Prisma failed-record recovery and the complete 17-migration chain', { timeout: 180000 }, async () => {
  const fullSchema = `payment_chain_${randomUUID().replaceAll('-', '')}`;
  const fullUrl = new URL(baseUrl);
  fullUrl.searchParams.set('schema', fullSchema);
  const db = new Client({ connectionString: fullUrl.toString(), options: `-c search_path=${fullSchema},pg_catalog` });
  await db.connect();
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'massaj-payment-chain-'));
  const fixtureMigrations = join(fixtureRoot, 'migrations');
  mkdirSync(fixtureMigrations);
  copyFileSync(join(root, 'prisma/schema.prisma'), join(fixtureRoot, 'schema.prisma'));
  copyFileSync(join(migrationRoot, 'migration_lock.toml'), join(fixtureMigrations, 'migration_lock.toml'));
  const copyMigration = name => {
    mkdirSync(join(fixtureMigrations, name));
    copyFileSync(join(migrationRoot, name, 'migration.sql'), join(fixtureMigrations, name, 'migration.sql'));
  };
  const env = { ...process.env, DATABASE_URL: fullUrl.toString(), NODE_ENV: 'test', PRISMA_HIDE_UPDATE_MESSAGE: '1' };
  const run = (entry, args) => {
    const result = spawnSync(process.execPath, [entry, ...args], { cwd: root, env, encoding: 'utf8', timeout: 90000 });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.replace(/postgres(?:ql)?:\/\/\S+/g, '[REDACTED_DB_URL]');
    return { status: result.status, output };
  };
  const deploy = () => run(join(root, 'node_modules/prisma/build/index.js'), ['migrate', 'deploy', '--schema', join(fixtureRoot, 'schema.prisma')]);
  const args = ['--confirm-db=massaj_p3b_test', '--confirm-host=127.0.0.1'];
  try {
    await db.query(`CREATE SCHEMA "${fullSchema}"`);
    oldMigrations.forEach(copyMigration);
    let result = deploy();
    assert.equal(result.status, 0, result.output);
    await seed(db);
    const before = await fingerprint(db);
    migrations.filter(name => name > repair).forEach(copyMigration);
    result = deploy();
    assert.notEqual(result.status, 0);
    // Prisma 6 can report only "current transaction is aborted" and leave logs
    // NULL; the direct PostgreSQL test above verifies the exact 23514 constraint.
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM "_prisma_migrations"
      WHERE migration_name=$1 AND finished_at IS NULL AND rolled_back_at IS NULL`, [blocked])).rows[0].n, 1);
    const receipt = (await db.query(`SELECT * FROM "Payment" WHERE "id"='50000000-0000-4000-8000-000000000002'`)).rows[0];
    await db.query(`UPDATE "Payment" SET "parentId"='20000000-0000-4000-8000-000000000001',
      "childId"='30000000-0000-4000-8000-000000000001',"amount"=300000 WHERE "id"=$1`, [receipt.id]);
    result = run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    assert.notEqual(result.status, 0, 'Ambiguous mapping must prevent deploy');
    assert.equal(await missing(db), 50);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM "_prisma_migrations" WHERE rolled_back_at IS NOT NULL')).rows[0].n, 0);
    await db.query('UPDATE "Payment" SET "parentId"=$1,"childId"=$2,"amount"=$3 WHERE "id"=$4',
      [receipt.parentId, receipt.childId, receipt.amount, receipt.id]);
    assert.equal(await fingerprint(db), before);
    result = run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), args);
    assert.equal(result.status, 0, result.output);
    assert.equal(await missing(db), 50, 'Dry-run must not persist links');
    result = run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    assert.equal(result.status, 0, result.output);
    assert.equal(await missing(db), 0);
    assert.equal(await fingerprint(db), before);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n, 17);
    result = run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    assert.equal(result.status, 0, result.output);
    assert.equal(await fingerprint(db), before);
  } finally {
    await db.end();
    // Only remove this newly created code fixture directory, never a database/schema.
    assert.ok(resolve(fixtureRoot).startsWith(resolve(tmpdir()) + sep + 'massaj-payment-chain-'));
    rmSync(fixtureRoot, { recursive: true });
  }
});
