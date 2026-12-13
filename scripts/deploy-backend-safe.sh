#!/usr/bin/env bash
# Operator-only. Run as the user who owns the existing PM2 daemon, in a maintenance window.
# Usage: bash deploy-backend-safe.sh <reviewed 40-character commit SHA>
set -Eeuo pipefail
umask 077
export MASSAJ_RELEASE_SHA="${1:?Pass the reviewed full commit SHA}"
command -v node >/dev/null
node <<'NODE'
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseEnv } = require('node:util');
const assert = require('node:assert/strict');
assert.equal(process.platform, 'linux', 'Run on the VPS, as the existing PM2 owner');
assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Node.js 24+ is required');
const sha = process.env.MASSAJ_RELEASE_SHA;
assert.match(sha, /^[0-9a-f]{40}$/);
let logDir;
function capture(command, args, env = process.env, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(result.status, 0, `${command} preflight failed; no deployment started`);
  return result.stdout.trim();
}
function run(label, command, args, env = process.env, cwd) {
  const fd = fs.openSync(path.join(logDir, `${label}.log`), 'w', 0o600);
  try {
    const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', fd, fd] });
    assert.equal(result.status, 0, `${label} failed; inspect private log in ${logDir}`);
    console.log(`PASS ${label}`);
  } finally { fs.closeSync(fd); }
}
function fileHash(file) {
  const hash = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(1024 * 1024);
  try { let size; while ((size = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, size)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const processes = JSON.parse(capture('pm2', ['jlist']));
const candidates = processes.filter(p => p.pm2_env.status === 'online' &&
  (process.env.MASSAJ_PM2_NAME ? p.name === process.env.MASSAJ_PM2_NAME : ['massaj-backend', 'massaj-backend-next'].includes(p.name)));
assert.equal(candidates.length, 1, 'Expected one active backend; set MASSAJ_PM2_NAME explicitly if needed');
const previous = candidates[0];
const name = previous.name;
const current = fs.realpathSync(previous.pm2_env.pm_cwd);
const sourceRepo = fs.realpathSync(previous.pm2_env.env?.MASSAJ_SOURCE_REPO || current);
const envFile = fs.realpathSync(path.join(current, '.env'));
assert.ok(fs.statSync(envFile).isFile(), 'Existing backend .env is required');
const runtime = { ...process.env, ...parseEnv(fs.readFileSync(envFile, 'utf8')), ...previous.pm2_env.env,
  NODE_ENV: 'production', NODE_OPTIONS: '--max-old-space-size=384', MASSAJ_SOURCE_REPO: sourceRepo };
const target = new URL(runtime.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(target.protocol));
assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname), 'Expected the local VPS PostgreSQL server');
const database = decodeURIComponent(target.pathname.slice(1));
assert.equal(database, process.env.MASSAJ_EXPECT_DB || 'child_rehab_crm');
assert.equal(target.searchParams.get('schema') || 'public', 'public');
const pgEnv = { ...process.env, PGHOST: target.hostname, PGPORT: target.port || '5432',
  PGUSER: decodeURIComponent(target.username), PGPASSWORD: decodeURIComponent(target.password),
  PGDATABASE: database, PGCONNECT_TIMEOUT: '10' };
for (const binary of ['git', 'npm', 'pm2', 'pg_dump', 'pg_restore', 'psql', 'curl', 'tar']) capture('sh', ['-c', 'command -v "$1"', 'sh', binary]);
assert.ok(capture('psql', ['-XAt', '-c', 'SHOW server_version'], pgEnv).startsWith('16.'), 'PostgreSQL 16 server required');
assert.match(capture('pg_dump', ['--version']), /\b16\./, 'Use PostgreSQL 16 client tools');
assert.match(capture('pg_restore', ['--version']), /\b16\./);
assert.equal(capture('git', ['status', '--porcelain', '--untracked-files=no'], process.env, sourceRepo), '', 'Tracked local edits must be preserved first');
const base = process.env.MASSAJ_RELEASES_DIR || path.join(path.dirname(sourceRepo), 'massaj-backend-releases');
fs.mkdirSync(base, { recursive: true, mode: 0o700 });
const disk = fs.statfsSync(base);
assert.ok(disk.bavail * disk.bsize >= 1500 * 1024 * 1024, 'At least 1.5 GB free disk space is required before preparing the release');
const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14) + '-' + process.pid;
logDir = path.join(base, `backup-${stamp}`);
const release = path.join(base, `${sha.slice(0, 12)}-${stamp}`);
fs.mkdirSync(logDir, { mode: 0o700 }); fs.mkdirSync(release, { mode: 0o700 });
const lock = path.join(base, '.deploy.lock');
const lockFd = fs.openSync(lock, 'wx', 0o600);
fs.writeFileSync(lockFd, String(process.pid));
const priorConfig = { apps: [{ name, script: previous.pm2_env.pm_exec_path, cwd: current,
  args: previous.pm2_env.args || [], interpreter: previous.pm2_env.exec_interpreter || 'node',
  exec_mode: previous.pm2_env.exec_mode === 'cluster_mode' ? 'cluster' : 'fork', instances: previous.pm2_env.instances || 1,
  env: runtime }] };
const oldConfigFile = path.join(logDir, 'previous-pm2.json');
fs.writeFileSync(oldConfigFile, JSON.stringify(priorConfig), { mode: 0o600 });
const backup = path.join(logDir, 'before.dump');
let stopped = false;
let schemaBefore;
let migrationAttempted = false;
const schemaState = env => capture('psql', ['-XAt', '-c',
  `SELECT coalesce(string_agg(migration_name || ':' || checksum || ':' || coalesce(finished_at::text,'FAILED') || ':' || coalesce(rolled_back_at::text,''), E'\n' ORDER BY migration_name, started_at),'') FROM "_prisma_migrations"`], env);
const rollbackFile = path.join(logDir, 'rollback.cjs');
const stateFile = path.join(logDir, 'rollback-state.json');
function createRollback() {
  fs.writeFileSync(stateFile, JSON.stringify({ name, oldConfigFile, pgEnv, schemaBefore, backup,
    backupSha: fileHash(backup) }), { mode: 0o600 });
  fs.writeFileSync(rollbackFile, `
const fs=require('node:fs'), crypto=require('node:crypto'), {spawnSync}=require('node:child_process'), assert=require('node:assert/strict');
const s=JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)},'utf8'));
function run(c,a,e=process.env){const r=spawnSync(c,a,{env:e,encoding:'utf8'});assert.equal(r.status,0,c+' failed; backend remains stopped');return r.stdout.trim();}
function fileHash(f){const h=crypto.createHash('sha256'),d=fs.openSync(f,'r'),b=Buffer.alloc(1048576);try{let n;while((n=fs.readSync(d,b,0,b.length,null)))h.update(b.subarray(0,n));}finally{fs.closeSync(d);}return h.digest('hex');}
run('pm2',['stop',s.name]);
assert.equal(fileHash(s.backup),s.backupSha,'Backup checksum mismatch');
const recovery=process.env.MASSAJ_ROLLBACK_DATABASE_URL;
let pg=s.pgEnv;
if(recovery){const u=new URL(recovery);assert.ok(['postgresql:','postgres:'].includes(u.protocol));assert.ok(['localhost','127.0.0.1'].includes(u.hostname));assert.equal(u.port||'5432',s.pgEnv.PGPORT);assert.notEqual(decodeURIComponent(u.pathname.slice(1)),s.pgEnv.PGDATABASE,'Restore into a SEPARATE recovery DB first');assert.equal(u.searchParams.get('schema')||'public','public');pg={...pg,PGHOST:u.hostname,PGPORT:u.port||'5432',PGUSER:decodeURIComponent(u.username),PGPASSWORD:decodeURIComponent(u.password),PGDATABASE:decodeURIComponent(u.pathname.slice(1))};}
const history=run('psql',['-XAt','-c',${JSON.stringify(`SELECT coalesce(string_agg(migration_name || ':' || checksum || ':' || coalesce(finished_at::text,'FAILED') || ':' || coalesce(rolled_back_at::text,''), E'\n' ORDER BY migration_name, started_at),'') FROM "_prisma_migrations"`)}],pg);
assert.equal(history,s.schemaBefore,'Schema changed. Keep writes stopped. Restore before.dump into a separately created empty recovery database with pg_restore --exit-on-error --single-transaction --no-owner --no-privileges; supply its URL as MASSAJ_ROLLBACK_DATABASE_URL and rerun rollback. Original DB is never auto-overwritten.');
const config=JSON.parse(fs.readFileSync(s.oldConfigFile,'utf8'));
if(recovery)config.apps[0].env.DATABASE_URL=recovery;
const destination=${JSON.stringify(path.join(logDir, 'rollback-pm2.json'))};
fs.writeFileSync(destination,JSON.stringify(config),{mode:0o600});
run('pm2',['startOrRestart',destination,'--only',s.name,'--update-env']);
run('curl',['--fail','--silent','--show-error','--max-time','10','--retry','10','--retry-delay','2','--retry-connrefused','http://127.0.0.1:'+Number(config.apps[0].env.PORT||3000)+'/api/v1/health/ready']);
run('pm2',['save']);console.log('Rollback health: PASS');
`, { mode: 0o600 });
  const launcher = path.join(logDir, 'rollback.sh');
  fs.writeFileSync(launcher, '#!/usr/bin/env bash\nset -Eeuo pipefail\numask 077\nnode ' + "'" + rollbackFile.replaceAll("'", "'\\''") + "'\n", { mode: 0o700 });
  console.log(`Rollback command: bash ${launcher}`);
}
try {
  run('fetch', 'git', ['fetch', 'origin', 'final-backend'], process.env, sourceRepo);
  assert.equal(capture('git', ['rev-parse', 'origin/final-backend'], process.env, sourceRepo), sha, 'Remote branch differs from reviewed commit');
  const archive = path.join(logDir, 'release.tar');
  run('archive', 'git', ['archive', '--format=tar', '--output', archive, sha], process.env, sourceRepo);
  run('extract', 'tar', ['-xf', archive, '-C', release]);
  fs.symlinkSync(envFile, path.join(release, '.env'));
  run('install', 'npm', ['ci', '--include=dev', '--no-audit', '--no-fund', '--offline=false'], runtime, release);
  run('typecheck', 'npm', ['run', 'typecheck'], runtime, release);
  run('build', 'npm', ['run', 'build'], runtime, release);
  run('prisma-validate', 'npm', ['run', 'prisma:validate'], runtime, release);
  run('audit', 'npm', ['audit', '--audit-level=high', '--offline=false', '--registry=https://registry.npmjs.org'], runtime, release);
  run('env-validation', 'node', ['-e', `const {environmentSchema}=require('./dist/config/env.validation');const r=environmentSchema.validate(process.env,{allowUnknown:true});if(r.error)process.exit(1);`], runtime, release);
  // Enter maintenance: the operator must also pause any external writers to this DB.
  run('stop-writers', 'pm2', ['stop', name]); stopped = true;
  const sessions = Number(capture('psql', ['-XAt', '-c', `SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'`], pgEnv));
  assert.equal(sessions, 0, 'Other database clients remain; stop external writers before deploying');
  schemaBefore = schemaState(pgEnv);
  run('backup', 'pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', backup], pgEnv);
  // A listing verifies archive readability; it is not presented as a restore rehearsal.
  fs.writeFileSync(backup + '.sha256', fileHash(backup) + '  before.dump\n', { mode: 0o600 });
  run('backup-manifest', 'pg_restore', ['--list', backup]);
  createRollback();
  const migrationArgs = ['scripts/deploy-legacy-payment-fix.cjs', '--confirm-db=' + database, '--confirm-host=' + target.hostname];
  run('migration-preflight', 'node', migrationArgs, runtime, release);
  migrationAttempted = true;
  run('migrations', 'node', [...migrationArgs, '--apply', '--maintenance-confirmed'], runtime, release);
  run('integrity', 'node', ['dist/database/data-integrity.audit.js'], { ...runtime, PRODUCTION_DIAGNOSTICS_APPROVED: 'true' }, release);
  const newConfigFile = path.join(logDir, 'release-pm2.json');
  const next = structuredClone(priorConfig); next.apps[0].cwd = release; next.apps[0].script = path.join(release, 'dist/main.js');
  fs.writeFileSync(newConfigFile, JSON.stringify(next), { mode: 0o600 });
  run('pm2-restart', 'pm2', ['startOrRestart', newConfigFile, '--only', name, '--update-env']);
  const healthUrl = 'http://127.0.0.1:' + Number(runtime.PORT || 3000) + '/api/v1/health/ready';
  run('health', 'curl', ['--fail', '--silent', '--show-error', '--max-time', '10', '--retry', '10', '--retry-delay', '2', '--retry-connrefused', healthUrl]);
  const health = JSON.parse(fs.readFileSync(path.join(logDir, 'health.log'), 'utf8'));
  assert.equal(health.status, 'ok'); assert.equal(health.database, 'up');
  assert.equal(health.migrations.pendingCount, 0); assert.equal(health.migrations.unfinishedCount, 0);
  const running = JSON.parse(capture('pm2', ['jlist'])).find(p => p.name === name);
  assert.equal(running.pm2_env.pm_exec_path, next.apps[0].script, 'PM2 did not switch to the reviewed release');
  run('pm2-save', 'pm2', ['save']);
  console.log(`DEPLOY PASS ${sha}; backup and rollback: ${logDir}`);
} catch (error) {
  console.error(error.message);
  if (stopped) {
    if (!migrationAttempted || schemaState(pgEnv) === schemaBefore) {
      run('automatic-code-rollback', 'pm2', ['startOrRestart', oldConfigFile, '--only', name, '--update-env']);
      console.error('Previous code restarted. Check its health before opening traffic.');
    } else {
      run('keep-writers-stopped', 'pm2', ['stop', name]);
      console.error(`Schema changed: automatic DB overwrite refused. Use the generated rollback script after recovery restore. Private backup: ${backup}`);
    }
  }
  process.exitCode = 1;
} finally {
  fs.closeSync(lockFd); fs.unlinkSync(lock);
}
NODE
