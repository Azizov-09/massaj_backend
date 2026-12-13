import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { createApiDocument } from './document';
import { responseContracts } from './response-contracts.generated';

describe('Generated OpenAPI wire contracts', () => {
  let app: INestApplication;
  const previous = { ...process.env };
  beforeAll(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://synthetic:unused@127.0.0.1:1/massaj_test',
      REDIS_URL: '', OUTBOX_ENABLED: 'false', SOCKET_ENABLED: 'false', SMS_ENABLED: 'false',
      FRONTEND_URL: 'http://localhost:5173', JWT_ACCESS_SECRET: randomBytes(40).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(40).toString('hex'), JWT_ACCESS_EXPIRES_IN: '15m', JWT_REFRESH_EXPIRES_IN: '7d',
      COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax',
    });
    const { AppModule } = await import('../../app/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); app.setGlobalPrefix('api/v1');
    // Documentation scanning needs no app.init(), DB connection or bootstrap seed.
  });
  afterAll(async () => {
    if (app) await app.close();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  });
  it('validates all active operations, exact success statuses, response references and role metadata', async () => {
    const doc = createApiDocument(app);
    const operations = Object.values(doc.paths).flatMap(item => Object.entries(item).filter(([verb]) => ['get', 'post', 'patch', 'put', 'delete', 'head', 'options'].includes(verb)).map(([, value]) => value));
    expect(operations).toHaveLength(114);
    for (const operation of operations) {
      const contract = responseContracts[operation.operationId!];
      expect(contract).toBeDefined();
      expect(operation.responses[contract!.status]).toBeDefined();
      if (contract!.schema) expect(operation.responses[contract!.status].content?.['application/json']?.schema).toBeDefined();
      if (contract!.roles) expect(operation['x-roles']).toEqual(contract!.roles);
    }
    expect(doc.paths['/api/v1/appointments/{id}/attendance']?.post?.responses['200']).toBeDefined();
    expect(doc.paths['/api/v1/charges']?.post?.responses['410']).toBeDefined();
    expect(doc.paths['/api/v1/auth/refresh']?.post?.responses['403']).toBeDefined();
    expect(doc.paths['/api/v1/auth/login']?.post?.responses['413']).toBeDefined();
    // Run the ESM validator in Node's native module loader, outside Jest's CJS VM.
    const validation = spawnSync(process.execPath, [join(process.cwd(), 'scripts/validate-openapi.cjs')], {
      input: JSON.stringify(doc), encoding: 'utf8', timeout: 30000,
    });
    expect(validation.error).toBeUndefined();
    expect({ status: validation.status, stderr: validation.stderr }).toEqual({ status: 0, stderr: '' });
  });
  it('documents nullable scalar request fields and numeric pagination without Object references', () => {
    const doc = createApiDocument(app);
    expect(doc.components?.schemas?.CreateParentDto).toMatchObject({ properties: { address: { type: 'string', nullable: true } } });
    const page = doc.paths['/api/v1/parents']?.get?.parameters?.find(p => !('$ref' in p) && p.name === 'page');
    expect(page).toMatchObject({ schema: { type: 'integer', minimum: 1 } });
  });
  it('retains Prisma mapped response properties that have no declaration node', () => {
    const doc = createApiDocument(app);
    const response = doc.paths['/api/v1/admins/{id}']?.patch?.responses['200'];
    if (!response || '$ref' in response) throw new Error('Admin update response is missing');
    const schema = response.content?.['application/json']?.schema;
    expect(schema).toHaveProperty('$ref');
    const name = (schema as { $ref: string }).$ref.split('/').pop()!;
    expect(doc.components?.schemas?.[name]).toMatchObject({
      required: expect.arrayContaining(['id', 'phone', 'fullName', 'role', 'status', 'updatedAt']),
      properties: { id: { type: 'string' }, phone: { type: 'string' }, updatedAt: { type: 'string', format: 'date-time' } },
    });
  });
});
