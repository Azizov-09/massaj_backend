import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import * as argon2 from 'argon2';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import request from 'supertest';
import { AppModule } from '../src/app/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { runReadOnlyDataIntegrityAudit } from '../src/database/data-integrity.audit';
import { observeResponseContracts } from './observe-response-contracts';

describe('Full real PostgreSQL family business flow and exact financial reconciliation', () => {
  let app: INestApplication;
  let db: PrismaService;
  let ownerToken: string;
  let parentToken: string;
  let family: string;
  let children: string[];
  let observer: ReturnType<typeof observeResponseContracts>;
  const password = 'SyntheticBusinessPassword123!';
  const rows: Array<{ scenario: string; expectedNet: number; actualNet: number; debt: number; balance: number }> = [];

  const get = async (route: string, token = ownerToken) => (await request(app.getHttpServer()).get('/api/v1' + route).set('Authorization', `Bearer ${token}`).expect(200)).body;
  const post = async (route: string, body: object) => (await request(app.getHttpServer()).post('/api/v1' + route).set('Authorization', `Bearer ${ownerToken}`).send(body).expect(201)).body;
  async function topUp(amount: number, key = randomUUID()) {
    return post('/payments/top-up', { parentId: family, amount, method: 'CASH', idempotencyKey: key });
  }
  async function checkpoint(scenario: string, expectedNet: number) {
    const account = await get(`/parents/${family}/balance`);
    expect(account).toMatchObject({ net: expectedNet, balance: Math.max(0, expectedNet), debt: Math.max(0, -expectedNet) });
    const wallet = await db.parentWallet.findUnique({ where: { parentId: family } });
    const ledger = await db.transaction.findMany({ where: { parentId: family, type: { not: 'EXPENSE' } } });
    const ledgerNet = ledger.reduce((sum, row) => sum + (row.direction === 'IN' ? row.amount : -row.amount), 0);
    expect(ledgerNet).toBe(expectedNet);
    if (wallet) expect(wallet.netUZS).toBe(BigInt(expectedNet));
    const debtorList = await get('/debtors');
    expect(debtorList.items.filter((row: { parentId: string }) => row.parentId === family)).toHaveLength(expectedNet < 0 ? 1 : 0);
    for (const route of [`/parents/${family}/financial-summary`, '/parent/my-balance', '/parent/my-debt']) {
      const value = await get(route, route.startsWith('/parent/') ? parentToken : ownerToken);
      expect(value.net).toBe(expectedNet); expect(value.debt).toBe(account.debt);
    }
    for (const child of children) expect((await get(`/children/${child}/balance`))[0].net).toBe(expectedNet);
    expect((await get('/analytics/dashboard')).familyDebt).toBe(account.debt);
    expect((await get('/analytics/debt')).familyDebt).toBe(account.debt);
    expect((await get('/reports/financial')).summary.net).toBe(expectedNet);
    rows.push({ scenario, expectedNet, actualNet: account.net, debt: account.debt, balance: account.balance });
    if (process.env.MASSAJ_FINANCIAL_EVIDENCE) writeFileSync(process.env.MASSAJ_FINANCIAL_EVIDENCE, JSON.stringify(rows, null, 2));
  }

  beforeAll(async () => {
    assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); app.setGlobalPrefix('api/v1'); app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    observer = observeResponseContracts(app);
    await app.init(); observer.initialize(); db = app.get(PrismaService);
    await db.user.create({ data: { fullName: 'Synthetic owner', phone: '+998909999901', passwordHash: await argon2.hash(password), role: Role.SUPER_ADMIN, admin: { create: {} }, specialist: { create: { specialization: 'Massage' } } } });
    ownerToken = (await request(app.getHttpServer()).post('/api/v1/auth/login').send({ phone: '+998909999901', password }).expect(200)).body.accessToken;
  });
  afterAll(async () => { if (app) await app.close(); });

  it('reconciles unpaid, partial/full/overpaid, sibling courses, refunds, concurrency, sessions and archived history', async () => {
    expect((await get('/reports/financial')).summary.net).toBe(0);
    expect((await get('/analytics/dashboard')).familyDebt).toBe(0);
    await request(app.getHttpServer()).post('/api/v1/admins').set('Authorization', `Bearer ${ownerToken}`).send({}).expect(410);
    const parent = await post('/parents', { fullName: 'Synthetic family', phone: '+998909999902', password });
    family = parent.id;
    expect(await db.parent.count({ where: { id: family } })).toBe(1);
    parentToken = (await request(app.getHttpServer()).post('/api/v1/auth/login').send({ phone: '+998909999902', password }).expect(200)).body.accessToken;
    children = [];
    const childCountBeforeValidation = await db.child.count();
    await request(app.getHttpServer()).post('/api/v1/children').set('Authorization', `Bearer ${ownerToken}`)
      .send({ firstName: 'Invalid calendar', birthDate: '2025-02-31', gender: 'MALE' }).expect(400);
    expect(await db.child.count()).toBe(childCountBeforeValidation);
    const servicesBeforeValidation = await db.service.count();
    for (const price of ['', true, false, null, [], {}]) {
      await request(app.getHttpServer()).post('/api/v1/services').set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'Invalid number', durationMinutes: 30, price }).expect(400);
    }
    expect(await db.service.count()).toBe(servicesBeforeValidation);
    for (const firstName of ['SyntheticOne', 'SyntheticTwo']) {
      const child = await post('/children', { firstName, birthDate: '2021-01-01', gender: 'MALE' });
      await post(`/children/${child.id}/parents/${family}`, { relationship: 'Mother', isPrimary: true }); children.push(child.id);
    }
    const service = await post('/services', { name: 'Synthetic massage', durationMinutes: 30, price: 50000 });
    const assignments: Array<{ id: string }> = [];
    for (const childId of children) assignments.push(await post('/service-assignments', { childId, serviceId: service.id, totalSessions: 2, startDate: '2026-12-01', workingDays: [0, 1, 2, 3, 4, 5, 6], idempotencyKey: randomUUID() }));
    await checkpoint('Course reservation creates no debt', 0);
    const appointments: Array<{ id: string }> = [];
    for (const assignment of assignments) appointments.push((await get('/appointments?assignmentId=' + assignment.id)).items[0]);
    const mark = async (id: string, status: 'PRESENT' | 'ABSENT', key = randomUUID()) => {
      const current = await get('/appointments/' + id);
      return (await request(app.getHttpServer()).post(`/api/v1/appointments/${id}/attendance`).set('Authorization', `Bearer ${ownerToken}`).send({ status, expectedVersion: current.version, idempotencyKey: key }).expect(200)).body;
    };
    await mark(appointments[0]!.id, 'PRESENT'); await checkpoint('No payment: first PRESENT charge', -50000);
    await mark(appointments[1]!.id, 'ABSENT'); await checkpoint('Sibling ABSENT: no charge', -50000);
    const payment = await topUp(20000); await checkpoint('Partial payment', -30000);
    await topUp(30000); await checkpoint('Full payment closes debt', 0);
    await topUp(70000); await checkpoint('Overpayment becomes family balance', 70000);
    await mark(appointments[1]!.id, 'PRESENT'); await checkpoint('Sibling PRESENT uses shared wallet', 20000);
    const other = (await get('/appointments?assignmentId=' + assignments[0]!.id)).items.find((row: { id: string }) => row.id !== appointments[0]!.id);
    await mark(other.id, 'PRESENT'); await checkpoint('New service on existing family balance creates debt', -30000);
    await Promise.all([topUp(10000), topUp(20000)]); await checkpoint('Concurrent partial payments close debt exactly once', 0);
    const key = randomUUID();
    const [first, duplicate] = await Promise.all([topUp(10000, key), topUp(10000, key)]);
    expect(first.payment.id).toBe(duplicate.payment.id);
    expect(await db.payment.count({ where: { idempotencyKey: key } })).toBe(1);
    await checkpoint('Concurrent duplicate deposit creates one payment', 10000);
    await post(`/payments/${payment.payment.id}/refund`, { amount: 20000, idempotencyKey: randomUUID() });
    await checkpoint('Refund reopens debt without deleting original receipt', -10000);
    await mark(appointments[0]!.id, 'ABSENT'); await checkpoint('PRESENT to ABSENT reverses charge', 40000);
    await mark(appointments[0]!.id, 'PRESENT'); await checkpoint('ABSENT to PRESENT charges once', -10000);
    const course = (await get('/children/' + children[0] + '/service-assignments')).find((row: { id: string }) => row.id === assignments[0]!.id);
    expect(course).toMatchObject({ completedSessions: 2, remainingSessions: 0 });
    const before = await db.payment.count();
    for (const amount of [0, -1, 0.5, 2000000001, true, false, '', null, [], {}]) await request(app.getHttpServer()).post('/api/v1/payments/top-up').set('Authorization', `Bearer ${ownerToken}`).send({ parentId: family, amount, method: 'CASH', idempotencyKey: randomUUID() }).expect(400);
    expect(await db.payment.count()).toBe(before);
    const payments = await db.payment.count({ where: { parentId: family } });
    const ledgerCount = await db.transaction.count({ where: { parentId: family } });
    await request(app.getHttpServer()).post(`/api/v1/parents/${family}/archive`).set('Authorization', `Bearer ${ownerToken}`).send({}).expect(200);
    expect(await db.payment.count({ where: { parentId: family } })).toBe(payments);
    expect(await db.transaction.count({ where: { parentId: family } })).toBe(ledgerCount);
    expect((await get(`/parents/${family}/balance`)).net).toBe(-10000);
    await request(app.getHttpServer()).get('/api/v1/parent/my-balance').set('Authorization', `Bearer ${parentToken}`).expect(401);
    const audit = await runReadOnlyDataIntegrityAudit(db);
    expect(audit.failedChecks).toBe(0);
    expect(observer.errors).toEqual([]);
  }, 60000);

  it('never disables both active SUPER_ADMIN accounts during simultaneous cross-account changes', async () => {
    const owner = await get('/auth/me');
    const other = await db.user.create({ data: { fullName: 'Synthetic second administrator', phone: '+998909999903', role: Role.SUPER_ADMIN, passwordHash: await argon2.hash(password), admin: { create: {} } } });
    const token = (await request(app.getHttpServer()).post('/api/v1/auth/login').send({ phone: other.phone, password }).expect(200)).body.accessToken as string;
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hold = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${owner.id}::uuid, ${other.id}::uuid) FOR UPDATE`;
      entered();
      await new Promise<void>(resolve => { release = resolve; });
    }, { timeout: 20000 });
    await ready;
    const first = request(app.getHttpServer()).patch(`/api/v1/admins/${other.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ status: 'INACTIVE' }).then(res => res.status);
    const second = request(app.getHttpServer()).patch(`/api/v1/admins/${owner.id}`).set('Authorization', `Bearer ${token}`).send({ status: 'INACTIVE' }).then(res => res.status);
    let waiting = 0;
    try {
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
        const blocked = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`;
        waiting = Number(blocked[0]?.count || 0);
        if (waiting < 2) await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally { release(); }
    await hold;
    expect(waiting).toBeGreaterThanOrEqual(2);
    expect((await Promise.all([first, second])).sort()).toEqual([200, 403]);
    expect(await db.user.count({ where: { role: Role.SUPER_ADMIN, status: 'ACTIVE' } })).toBe(1);
  }, 30000);
});
