const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

// Exercise the release/rollback gates with synthetic files and a fully intercepted CLI.
// No real subprocess, server, database or PM2 daemon is used by these tests.
const shell = fs.readFileSync(path.join(__dirname, '../scripts/deploy-backend-safe.sh'), 'utf8');
const source = shell.split("node <<'NODE'")[1].replace(/\nNODE\s*$/, '');
for (const scenario of ['success', 'build-failure', 'backup-failure', 'migration-failure', 'health-failure']) {
  test(`safe deployment ${scenario}`, () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'massaj-deploy-safety-'));
    const current = path.join(temporary, 'current'); fs.mkdirSync(current);
    fs.writeFileSync(path.join(current, '.env'), 'DATABASE_URL=postgresql://synthetic:unused@127.0.0.1:5432/child_rehab_crm\nPORT=3000\n');
    const sourceRepo = path.join(temporary, 'checkout'); fs.mkdirSync(sourceRepo);
    const sha = 'a'.repeat(40), calls = [];
    let history = 'original-schema';
    let running = { name: 'massaj-backend', pm2_env: { status: 'online', pm_cwd: current,
      pm_exec_path: path.join(current, 'dist/main.js'), env: { MASSAJ_SOURCE_REPO: sourceRepo }, exec_mode: 'fork_mode' } };
    const fakeProcess = { platform: 'linux', versions: { node: '24.11.1' }, pid: process.pid, exitCode: 0,
      env: { MASSAJ_RELEASE_SHA: sha, MASSAJ_RELEASES_DIR: path.join(temporary, 'releases') } };
    function spawnSync(command, args, options) {
      calls.push([command, ...args]);
      if (command === 'git') assert.equal(options.cwd, sourceRepo, 'Git must use the retained checkout, not the archived running release');
      let status = 0, stdout = '';
      if (command === 'pm2' && args[0] === 'jlist') stdout = JSON.stringify([running]);
      else if (command === 'pm2' && args[0] === 'startOrRestart') {
        const config = JSON.parse(fs.readFileSync(args[1], 'utf8')).apps[0];
        assert.equal(config.env.MASSAJ_SOURCE_REPO, sourceRepo);
        running = { name: config.name, pm2_env: { status: 'online', pm_cwd: config.cwd, pm_exec_path: config.script } };
      } else if (command === 'psql') {
        stdout = args.at(-1).includes('server_version') ? '16.16' : args.at(-1).includes('pg_stat_activity') ? '0' : history;
      } else if (['pg_dump', 'pg_restore'].includes(command) && args[0] === '--version') stdout = 'PostgreSQL 16.16';
      else if (command === 'git' && args[0] === 'rev-parse') stdout = sha;
      else if (command === 'pg_dump' && args.includes('--file')) {
        if (scenario === 'backup-failure') status = 1;
        else fs.writeFileSync(args[args.indexOf('--file') + 1], 'synthetic-backup');
      } else if (command === 'npm' && args.join(' ') === 'run build' && scenario === 'build-failure') status = 1;
      else if (command === 'node' && args.includes('--apply') && scenario === 'migration-failure') { history = 'changed-schema'; status = 1; }
      else if (command === 'curl') {
        if (scenario === 'health-failure') status = 1;
        else stdout = JSON.stringify({ status: 'ok', database: 'up', migrations: { pendingCount: 0, unfinishedCount: 0 } });
      }
      if (options.stdio?.[1] !== undefined) fs.writeSync(options.stdio[1], stdout);
      return { status, stdout };
    }
    try {
      const fakeFs = Object.create(fs);
      fakeFs.statfsSync = () => ({ bavail: 10000000, bsize: 4096 });
      fakeFs.symlinkSync = (from, to) => fs.copyFileSync(from, to);
      vm.runInNewContext(source, {
        require: name => name === 'node:child_process' ? { spawnSync } : name === 'node:fs' ? fakeFs : require(name),
        process: fakeProcess, console: { log() {}, error() {} }, Buffer, URL, structuredClone,
      }, { timeout: 5000 });
      const migrations = calls.filter(c => c[0] === 'node' && c.includes('--apply'));
      const starts = calls.filter(c => c[0] === 'pm2' && c[1] === 'startOrRestart');
      const stops = calls.filter(c => c[0] === 'pm2' && c[1] === 'stop');
      assert.equal(fakeProcess.exitCode, scenario === 'success' ? 0 : 1);
      if (scenario === 'build-failure') { assert.equal(stops.length, 0); assert.equal(migrations.length, 0); }
      if (scenario === 'backup-failure') { assert.equal(migrations.length, 0); assert.equal(running.pm2_env.pm_cwd, current); }
      if (scenario === 'migration-failure') { assert.equal(starts.length, 0); assert.equal(stops.length, 2); }
      if (scenario === 'health-failure') { assert.equal(starts.length, 2); assert.equal(running.pm2_env.pm_cwd, current); }
      if (scenario === 'success') { assert.notEqual(running.pm2_env.pm_cwd, current); assert.ok(calls.some(c => c[0] === 'pm2' && c[1] === 'save')); }
      const backupDir = fs.readdirSync(path.join(temporary, 'releases')).find(n => n.startsWith('backup-'));
      const rollback = path.join(temporary, 'releases', backupDir, 'rollback.cjs');
      if (fs.existsSync(rollback)) new vm.Script(fs.readFileSync(rollback, 'utf8'));
      assert.equal(fs.existsSync(path.join(temporary, 'releases', '.deploy.lock')), false);
    } finally {
      assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep + 'massaj-deploy-safety-'));
      fs.rmSync(temporary, { recursive: true });
    }
  });
}
