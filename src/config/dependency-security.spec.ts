import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Exercise the dependency resolved by Prisma, rather than an unrelated root copy.
const prismaRequire = createRequire(require.resolve('@prisma/config'));
const { deepmerge } = prismaRequire('deepmerge-ts') as typeof import('deepmerge-ts');

describe('Prisma scoped security override compatibility', () => {
  it('preserves config record merging, array concatenation and undefined handling', () => {
    expect(deepmerge(
      { schema: 'old.prisma', migrations: { path: 'old', seed: 'keep' }, list: [1], keep: 'yes' },
      { schema: 'schema.prisma', migrations: { path: 'prisma/migrations' }, list: [2], keep: undefined },
    )).toEqual({
      schema: 'schema.prisma', migrations: { path: 'prisma/migrations', seed: 'keep' },
      list: [1, 2], keep: 'yes',
    });
  });

  it('terminates on the recursive object graph from GHSA-ggr8-5vv4-36mx', () => {
    const left: { self?: unknown } = {};
    const right: { self?: unknown } = {};
    left.self = left;
    right.self = right;
    const result = deepmerge(left, right);
    expect(result.self).toBe(result);
  });

  it('loads a real Prisma config through its dynamic ESM imports without a database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'massaj-prisma-config-'));
    if (dirname(resolve(directory)) !== resolve(tmpdir())) {
      throw new Error('Refusing to use a config fixture outside the temporary directory');
    }
    try {
      writeFileSync(join(directory, 'prisma.config.cjs'),
        `const { defineConfig } = require(${JSON.stringify(require.resolve('prisma/config'))});\n` +
        'module.exports = defineConfig({ schema: "prisma/schema.prisma", migrations: { path: "prisma/migrations", seed: "ts-node prisma/seed.ts" } });\n');
      const script = `
        const assert = require('node:assert/strict');
        const { loadConfigFromFile } = require(${JSON.stringify(require.resolve('@prisma/config'))});
        loadConfigFromFile({ configRoot: ${JSON.stringify(directory)} }).then(result => {
          assert.ok(!result.error, result.error?.error?.message);
          assert.ok(result.config.schema.endsWith('schema.prisma'));
          assert.equal(result.config.migrations.seed, 'ts-node prisma/seed.ts');
        }).catch(error => { console.error(error.message); process.exitCode = 1; });
      `;
      const result = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_ENV: 'test' },
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
