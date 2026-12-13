const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { readFileSync, readdirSync, mkdirSync, copyFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join, resolve, sep } = require('node:path');
const { tmpdir } = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { legacyGoalsFingerprint } = require('../scripts/lib/legacy-goals-fingerprint.cjs');

const root = resolve(__dirname, '..');
const migrationRoot = join(root, 'prisma/migrations');
const repair = '20261018085000_link_legacy_payment_transactions';
const blocked = '20261018090000_restore_appointments_and_finance_integrity';
const goalsBlocked = '20261018091000_remove_goals';
const goalsPreserve = '20261018090500_preserve_legacy_goals';
const clinicalDates = '20261017090000_add_clinical_event_dates';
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
  const expectedPort = process.env.MASSAJ_TEST_PG_PORT || '5432';
  if (process.env.MASSAJ_TEST_PG_PORT) {
    assert.equal(process.env.NODE_ENV, 'test');
    assert.equal(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
    assert.ok(Number.isInteger(Number(expectedPort)) && Number(expectedPort) >= 1024 && Number(expectedPort) <= 65535);
  }
  assert.equal(url.port || '5432', expectedPort);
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
  await db.query(`
    INSERT INTO "User" ("id","fullName","phone","passwordHash","role","updatedAt")
      VALUES ('90000000-0000-4000-8000-000000000001','Synthetic specialist','+998991234567','not-a-login-hash','SPECIALIST',now());
    INSERT INTO "Specialist" ("id","userId","specialization","updatedAt") VALUES
      ('91000000-0000-4000-8000-000000000001','90000000-0000-4000-8000-000000000001','Synthetic therapy',now());
    INSERT INTO "Employee" ("id","fullName","position","phone","email","salary","updatedAt") VALUES
      (gen_random_uuid(),'Synthetic employee','Reception','+998881234567','synthetic@example.invalid',1000000,now());
    INSERT INTO "Goal" ("id","childId","specialistId","title","description","targetDate","status","progress","createdAt","updatedAt")
      SELECT gen_random_uuid(),"id",'91000000-0000-4000-8000-000000000001','Synthetic clinical goal',
        'Legacy clinical history must survive', '2026-12-31',
        (CASE row_number() OVER (ORDER BY "id")%3 WHEN 0 THEN 'ACTIVE' WHEN 1 THEN 'COMPLETED' ELSE 'PAUSED' END)::"GoalStatus",
        37, '2026-01-01', '2026-02-01' FROM "Child" ORDER BY "id" LIMIT 50;
    INSERT INTO "Attendance" ("id","childId","specialistId","status","note","date","updatedAt")
      SELECT gen_random_uuid(),"id",'91000000-0000-4000-8000-000000000001',
        (CASE row_number() OVER (ORDER BY "id")%4 WHEN 0 THEN 'PRESENT' WHEN 1 THEN 'ABSENT'
          WHEN 2 THEN 'LATE' ELSE 'NO_SHOW' END)::"AttendanceStatus", 'Synthetic legacy attendance','2026-01-02',now() FROM "Child";
  `);
  const hasDates = (await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name='Assessment' AND column_name='assessedAt') AS present`)).rows[0].present;
  await db.query(`INSERT INTO "Assessment" ("id","childId","specialistId","movement","coordination","flexibility",
    "activityTolerance","sessionResponse","professionalObservation","createdAt","updatedAt"${hasDates ? ',"assessedAt"' : ''})
    SELECT gen_random_uuid(),"id",'91000000-0000-4000-8000-000000000001','Legacy movement','Legacy coordination',
    'Legacy flexibility','Legacy tolerance','Legacy response','Legacy professional observation','2026-01-03','2026-01-04'
    ${hasDates ? ",'2026-01-03'" : ''} FROM "Child";
    INSERT INTO "ProgressEntry" ("id","childId","specialistId","title","description","createdAt","updatedAt"${hasDates ? ',"occurredAt"' : ''})
    SELECT gen_random_uuid(),"id",'91000000-0000-4000-8000-000000000001','Legacy progress','Clinical history',
    '2026-01-05','2026-01-06'${hasDates ? ",'2026-01-05'" : ''} FROM "Child";`);
}

async function clinicalFingerprint(db) {
  const clinical = [];
  for (const [table, columns] of [
    ['Assessment', '"id","childId","specialistId","movement","coordination","flexibility","activityTolerance","sessionResponse","professionalObservation","createdAt","updatedAt"'],
    ['ProgressEntry', '"id","childId","specialistId","title","description","createdAt","updatedAt"'],
    ['Attendance', '"id","childId","specialistId","status","note","date","createdAt","updatedAt"'],
    ['Employee', '"id","fullName","position","phone","salary","status","joinedAt","notes","createdAt","updatedAt"'],
  ]) clinical.push({ table, rows: (await db.query(`SELECT ${columns} FROM "${table}" ORDER BY "id"`)).rows });
  clinical.push({ goals: await legacyGoalsFingerprint(db) });
  return createHash('sha256').update(JSON.stringify(clinical)).digest('hex');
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
  assert.deepEqual(identity, { db: 'massaj_p3b_test', usr: 'p3b_tester', host: '127.0.0.1', port: Number(baseUrl.port || 5432) });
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

test('reveals the first remove_goals SQL error: P0001, fifty retained Goal rows', async () => {
  await client.query('SAVEPOINT old_goals');
  await assert.rejects(client.query(body(sql(goalsBlocked))), error =>
    error.code === 'P0001' && /Goals removal blocked: 50 Goal rows remain/.test(error.message));
  await client.query('ROLLBACK TO SAVEPOINT old_goals');
  assert.equal((await legacyGoalsFingerprint(client)).count, 50);
});

test('preserves Goal rows, type OID, table OID, FK restrictions and indexes before executing original removal SQL', async () => {
  const before = await clinicalFingerprint(client);
  const metadata = (await client.query(`SELECT '"Goal"'::regclass::oid AS relation,
    '"GoalStatus"'::regtype::oid AS status, '"Goal_pkey"'::regclass::oid AS index`)).rows[0];
  await client.query(body(sql(goalsPreserve)));
  await client.query(body(sql(goalsBlocked)));
  assert.equal(await clinicalFingerprint(client), before);
  const archived = (await client.query(`SELECT to_regclass($1)::oid AS relation,
    to_regtype($2)::oid AS status, to_regclass($3)::oid AS index`, [
    `"${schema}_legacy_goals"."Goal"`, `"${schema}_legacy_goals"."GoalStatus"`, `"${schema}_legacy_goals"."Goal_pkey"`,
  ])).rows[0];
  assert.deepEqual(archived, metadata);
  await client.query('SAVEPOINT bad_goal_fk');
  await assert.rejects(client.query(`UPDATE "${schema}_legacy_goals"."Goal" SET "childId"=gen_random_uuid()`),
    error => error.code === '23503' && error.constraint === 'Goal_childId_fkey');
  await client.query('ROLLBACK TO SAVEPOINT bad_goal_fk');
  await client.query(body(sql(goalsPreserve)));
  assert.equal(await clinicalFingerprint(client), before);
});

test('blocks archive collisions without merging, overwriting or moving source clinical rows', async () => {
  await client.query(`CREATE SCHEMA "${schema}_legacy_goals"; CREATE TABLE "${schema}_legacy_goals"."Goal" ("id" uuid)`);
  const before = (await client.query('SELECT * FROM "Goal" ORDER BY "id"')).rows;
  await client.query('SAVEPOINT archive_collision');
  await assert.rejects(client.query(body(sql(goalsPreserve))), /LEGACY_GOALS_BLOCKED: archive name collision/);
  await client.query('ROLLBACK TO SAVEPOINT archive_collision');
  assert.deepEqual((await client.query('SELECT * FROM "Goal" ORDER BY "id"')).rows, before);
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

for (const phase of ['finance', 'goals', 'preclinical', 'invalid-phone']) test(
  `rehearses ${phase} legacy state across all pending migrations with populated clinical tables`, { timeout: 180000 }, async () => {
  const fullSchema = `payment_chain_${randomUUID().replaceAll('-', '')}`;
  const fullUrl = new URL(baseUrl);
  fullUrl.searchParams.set('schema', fullSchema);
  fullUrl.searchParams.set('options', `-c search_path=${fullSchema},pg_catalog -c statement_timeout=15000 -c lock_timeout=10000`);
  const db = new Client({ connectionString: fullUrl.toString(), query_timeout: 20000,
    options: `-c search_path=${fullSchema},pg_catalog -c statement_timeout=15000 -c lock_timeout=10000` });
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
  const run = (entry, args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: root, env, windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    }, 90000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, output: output.replace(/postgres(?:ql)?:\/\/\S+/g, '[REDACTED_DB_URL]') });
    });
  });
  const deploy = () => run(join(root, 'node_modules/prisma/build/index.js'), ['migrate', 'deploy', '--schema', join(fixtureRoot, 'schema.prisma')]);
  const args = ['--confirm-db=massaj_p3b_test', '--confirm-host=127.0.0.1'];
  try {
    await db.query(`CREATE SCHEMA "${fullSchema}"`);
    assert.equal((await db.query('SELECT current_schema() AS name')).rows[0].name, fullSchema,
      'Every fixture connection must use its own schema, never public or another locked fixture');
    const initial = phase === 'preclinical' ? oldMigrations.filter(name => name !== clinicalDates) : oldMigrations;
    initial.forEach(copyMigration);
    let result = await deploy();
    assert.equal(result.status, 0, result.output);
    await seed(db);
    const before = await fingerprint(db);
    const clinicalBefore = await clinicalFingerprint(db);
    const failedName = phase === 'finance' ? blocked : goalsBlocked;
    if (phase === 'preclinical') copyMigration(clinicalDates);
    if (phase !== 'finance') copyMigration(repair);
    migrations.filter(name => name > repair && name !== goalsPreserve).forEach(copyMigration);
    result = await deploy();
    assert.notEqual(result.status, 0);
    // Prisma 6 can report only "current transaction is aborted" and leave logs
    // NULL; the direct PostgreSQL test above verifies the exact 23514 constraint.
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM "_prisma_migrations"
      WHERE migration_name=$1 AND finished_at IS NULL AND rolled_back_at IS NULL`, [failedName])).rows[0].n, 1);
    const missingBefore = phase === 'finance' ? 50 : 0;
    assert.equal(await missing(db), missingBefore);
    assert.equal(await clinicalFingerprint(db), clinicalBefore);
    const receipt = (await db.query(`SELECT * FROM "Payment" WHERE "id"='50000000-0000-4000-8000-000000000002'`)).rows[0];
    await db.query(`UPDATE "Payment" SET "parentId"='20000000-0000-4000-8000-000000000001',
      "childId"='30000000-0000-4000-8000-000000000001',"amount"=300000 WHERE "id"=$1`, [receipt.id]);
    result = await run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    assert.notEqual(result.status, 0, 'Ambiguous mapping must prevent deploy');
    assert.equal(await missing(db), missingBefore);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM "_prisma_migrations" WHERE rolled_back_at IS NOT NULL')).rows[0].n, 0);
    await db.query('UPDATE "Payment" SET "parentId"=$1,"childId"=$2,"amount"=$3 WHERE "id"=$4',
      [receipt.parentId, receipt.childId, receipt.amount, receipt.id]);
    assert.equal(await fingerprint(db), before);
    result = await run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), args);
    assert.equal(result.status, 0, result.output);
    assert.equal(await missing(db), missingBefore, 'Dry-run must not persist links');
    assert.equal((await db.query(`SELECT to_regclass('"Goal"') IS NOT NULL AS present`)).rows[0].present, true,
      'Dry-run must roll back the archive move');
    if (phase === 'invalid-phone') {
      await db.query(`UPDATE "User" SET "phone"='invalid-legacy-phone' WHERE "id"='10000000-0000-4000-8000-000000000001'`);
    }
    result = await run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    if (phase === 'invalid-phone') {
      assert.notEqual(result.status, 0);
      assert.match(result.output, /FIRST_SQL_ERROR migration=20261024120000_phone_identity_and_user_lifecycle code=P0001 message=PHONE_IDENTITY_PREFLIGHT/);
      assert.equal((await db.query(`SELECT "phone" FROM "User" WHERE "id"='10000000-0000-4000-8000-000000000001'`)).rows[0].phone,
        'invalid-legacy-phone', 'Never invent an identity to force a later migration through');
      assert.equal(await clinicalFingerprint(db), clinicalBefore);
      assert.equal(await fingerprint(db), before);
      return;
    }
    assert.equal(result.status, 0, result.output);
    assert.equal(await missing(db), 0);
    assert.equal(await fingerprint(db), before);
    assert.equal(await clinicalFingerprint(db), clinicalBefore);
    assert.equal((await legacyGoalsFingerprint(db)).count, 50);
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM "Assessment" WHERE "assessedAt" <> "createdAt"`)).rows[0].n, 0);
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM "ProgressEntry" WHERE "occurredAt" <> "createdAt"`)).rows[0].n, 0);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].n, 18);
    result = await run(join(root, 'scripts/deploy-legacy-payment-fix.cjs'), [...args, '--apply', '--maintenance-confirmed']);
    assert.equal(result.status, 0, result.output);
    assert.equal(await fingerprint(db), before);
    assert.equal(await clinicalFingerprint(db), clinicalBefore);
  } finally {
    await db.end();
    // Only remove this newly created code fixture directory, never a database/schema.
    assert.ok(resolve(fixtureRoot).startsWith(resolve(tmpdir()) + sep + 'massaj-payment-chain-'));
    rmSync(fixtureRoot, { recursive: true });
  }
});
