import { ClassSerializerInterceptor, RequestMethod, Type, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { NotificationType, OutboxStatus, Role, SpecialistStatus, UserStatus, Gender } from '@prisma/client';
import * as argon2 from 'argon2';
import { Queue } from 'bullmq';
import cookieParser from 'cookie-parser';
import { randomInt, randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { observeResponseContracts } from './observe-response-contracts';
import { IS_PUBLIC_KEY } from '../src/common/decorators/public.decorator';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import {
  buildApiHelmetMiddleware,
  buildCorsOptions,
  buildSwaggerHelmetMiddleware,
} from '../src/common/utils/http-config.util';
import { AppConfiguration } from '../src/config/configuration';
import { PrismaService } from '../src/database/prisma.service';
import { assertP3bIntegrationDatabaseUrl } from '../src/database/run-db-integration';
import { OutboxJob, OutboxService } from '../src/infrastructure/outbox/outbox.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';

describe('P7 Security, Auth Hardening, Outbox & IDOR Matrix Integration Suite (PG 18, no Redis)', () => {
  let app: NestExpressApplication;
  let contracts: ReturnType<typeof observeResponseContracts>;
  let AppModuleClass: Type<unknown>;
  let prisma: PrismaService;
  let jwt: JwtService;
  let authService: AuthService;
  let notificationsService: NotificationsService;

  const accessSecret = 'P7-Access-Secret-Key-With-Strong-Entropy-987654!';
  const refreshSecret = 'P7-Refresh-Secret-Key-Different-Entropy-123456!';
  const rand = String(randomInt(1_000_000, 10_000_000));
  const phoneOf = (tag: string, n: number) => `+998${tag}${rand}${n}`;
  const rawPassword = 'StrongP7Password!2026';

  const ids = {
    ownerUser: randomUUID(),
    ownerSession: randomUUID(),
    ownerSpec: randomUUID(),
    specUser: randomUUID(),
    specSession: randomUUID(),
    specProfile: randomUUID(),
    parentAUser: randomUUID(),
    parentASession: randomUUID(),
    parentA: randomUUID(),
    parentBUser: randomUUID(),
    parentBSession: randomUUID(),
    parentB: randomUUID(),
    childA: randomUUID(),
    childB: randomUUID(),
  };

  let ownerPhone: string;
  let parentAPhone: string;
  let ownerToken: string;
  let specToken: string;
  let parentAToken: string;
  let parentBToken: string;

  beforeAll(async () => {
    assertP3bIntegrationDatabaseUrl(process.env.DATABASE_URL);
    process.env.REDIS_URL = '';
    delete process.env.SUPER_ADMIN_PHONE;
    delete process.env.SUPER_ADMIN_PASSWORD;
    delete process.env.SUPER_ADMIN_FULL_NAME;
    process.env.NODE_ENV = 'test';
    process.env.JWT_ACCESS_SECRET = accessSecret;
    process.env.JWT_REFRESH_SECRET = refreshSecret;
    process.env.JWT_ACCESS_EXPIRES_IN = '15m';
    process.env.JWT_REFRESH_EXPIRES_IN = '7d';
    process.env.FRONTEND_URL = 'http://localhost:5173';
    process.env.FRONTEND_ORIGINS = 'https://crm.example.com';
    process.env.TRUST_PROXY = 'false';
    process.env.REQUEST_BODY_LIMIT = '1mb';
    process.env.COOKIE_SECURE = 'false';
    delete process.env.COOKIE_DOMAIN;
    process.env.SMS_ENABLED = 'false';
    process.env.THROTTLE_TTL = '60000';
    process.env.THROTTLE_LIMIT = '5000';
    process.env.LOGIN_THROTTLE_TTL = '60000';
    process.env.LOGIN_THROTTLE_LIMIT = '100';
    process.env.MAX_ASSIGNMENT_SESSIONS = '25';

    const { AppModule } = await import('../src/app/app.module');
    AppModuleClass = AppModule;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModuleClass],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    contracts = observeResponseContracts(app);
    const cfg = app.get<ConfigService<AppConfiguration>>(ConfigService);
    app.set('trust proxy', cfg.getOrThrow('trustProxy', { infer: true }));
    app.useBodyParser('json', { limit: cfg.getOrThrow('requestBodyLimit', { infer: true }) });
    app.useBodyParser('urlencoded', {
      limit: cfg.getOrThrow('requestBodyLimit', { infer: true }),
      extended: true,
    });
    app.setGlobalPrefix('api/v1');

    const apiHelmet = buildApiHelmetMiddleware();
    const swaggerHelmet = buildSwaggerHelmetMiddleware();
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/api/docs' || req.path.startsWith('/api/docs/')) {
        return swaggerHelmet(req, res, next);
      }
      return apiHelmet(req, res, next);
    });
    app.use(cookieParser());
    app.enableCors(buildCorsOptions());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: false },
      }),
    );
    app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));
    await app.init();
    contracts.initialize();

    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    authService = app.get(AuthService);
    notificationsService = app.get(NotificationsService);

    const passwordHash = await argon2.hash(rawPassword, { type: argon2.argon2id });
    const expiresAt = new Date(Date.now() + 86_400_000);
    ownerPhone = phoneOf('1', 1);
    parentAPhone = phoneOf('3', 1);

    await prisma.user.createMany({
      data: [
        { id: ids.ownerUser, fullName: 'P7 Owner', phone: ownerPhone, passwordHash, role: Role.SUPER_ADMIN, status: UserStatus.ACTIVE },
        { id: ids.specUser, fullName: 'P7 Specialist', phone: phoneOf('2', 1), passwordHash, role: Role.SPECIALIST, status: UserStatus.ACTIVE },
        { id: ids.parentAUser, fullName: 'P7 Parent A', phone: parentAPhone, passwordHash, role: Role.PARENT, status: UserStatus.ACTIVE },
        { id: ids.parentBUser, fullName: 'P7 Parent B', phone: phoneOf('4', 1), passwordHash, role: Role.PARENT, status: UserStatus.ACTIVE },
      ],
    });
    await prisma.userSession.createMany({
      data: [
        { id: ids.ownerSession, userId: ids.ownerUser, refreshTokenHash: 's', expiresAt },
        { id: ids.specSession, userId: ids.specUser, refreshTokenHash: 's', expiresAt },
        { id: ids.parentASession, userId: ids.parentAUser, refreshTokenHash: 's', expiresAt },
        { id: ids.parentBSession, userId: ids.parentBUser, refreshTokenHash: 's', expiresAt },
      ],
    });
    await prisma.specialist.createMany({
      data: [
        { id: ids.ownerSpec, userId: ids.ownerUser, specialization: 'Owner Pediatric', status: SpecialistStatus.ACTIVE },
        { id: ids.specProfile, userId: ids.specUser, specialization: 'Massage', status: SpecialistStatus.ACTIVE },
      ],
    });
    await prisma.parent.createMany({
      data: [
        { id: ids.parentA, userId: ids.parentAUser },
        { id: ids.parentB, userId: ids.parentBUser },
      ],
    });
    await prisma.child.createMany({
      data: [
        { id: ids.childA, firstName: 'Child', lastName: 'Alpha', birthDate: new Date('2021-02-01T00:00:00Z'), gender: Gender.MALE },
        { id: ids.childB, firstName: 'Child', lastName: 'Beta', birthDate: new Date('2021-05-01T00:00:00Z'), gender: Gender.FEMALE },
      ],
    });
    await prisma.childParent.createMany({
      data: [
        { id: randomUUID(), childId: ids.childA, parentId: ids.parentA, relationship: 'Mother', isPrimary: true },
        { id: randomUUID(), childId: ids.childB, parentId: ids.parentB, relationship: 'Father', isPrimary: true },
      ],
    });

    ownerToken = jwt.sign(
      { sub: ids.ownerUser, sid: ids.ownerSession, role: Role.SUPER_ADMIN, tv: 0 },
      { secret: accessSecret, algorithm: 'HS256' },
    );
    specToken = jwt.sign(
      { sub: ids.specUser, sid: ids.specSession, role: Role.SPECIALIST, tv: 0 },
      { secret: accessSecret, algorithm: 'HS256' },
    );
    parentAToken = jwt.sign(
      { sub: ids.parentAUser, sid: ids.parentASession, role: Role.PARENT, tv: 0 },
      { secret: accessSecret, algorithm: 'HS256' },
    );
    parentBToken = jwt.sign(
      { sub: ids.parentBUser, sid: ids.parentBSession, role: Role.PARENT, tv: 0 },
      { secret: accessSecret, algorithm: 'HS256' },
    );
  });

  afterAll(() => {
    expect(contracts?.errors).toEqual([]);
    expect(contracts?.checked.has('PATCH /api/v1/notifications/read-all 401')).toBe(true);
  });
  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('D.1 & D.6: boots without REDIS_URL, passes /health/live and /health/ready with redis=disabled, and configures DB statement_timeout', async () => {
    const live = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    expect(live.body.status).toBe('ok');

    const ready = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    expect(ready.body).toEqual(
      expect.objectContaining({
        status: 'ok',
        database: 'up',
        migrations: expect.objectContaining({ status: 'up', unfinishedCount: 0 }),
        redis: { optional: true, enabled: false, connected: false, status: 'disabled' },
      }),
    );

    const timeoutRows = await prisma.$queryRaw<Array<{ statement_timeout: string }>>`SHOW statement_timeout`;
    expect(timeoutRows[0]?.statement_timeout).toBe('15s');
  });

  it('C.1..C.4: ignores spoofed X-Forwarded-For under TRUST_PROXY=false, enforces strict API CSP, CORS allowlist, 1mb body limit, and 1827d date span', async () => {
    // 1. Strict API CSP (no unsafe-inline / unsafe-eval)
    const cspRes = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    const csp = String(cspRes.headers['content-security-policy'] ?? '');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');

    // 2. Spoofed X-Forwarded-For ignored because trust proxy is false
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', '203.0.113.99')
      .send({ phone: ownerPhone, password: rawPassword })
      .expect(200);

    const setCookies = loginRes.headers['set-cookie'] as unknown as string[] | undefined;
    expect(Array.isArray(setCookies)).toBe(true);
    expect(setCookies![0]).toContain('HttpOnly');
    expect(setCookies![0]).toContain('Path=/api/v1/auth');
    expect(setCookies![0]).toContain('SameSite=Lax');

    const recentSession = await prisma.userSession.findFirstOrThrow({
      where: { userId: ids.ownerUser, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    expect(recentSession.ip).not.toBe('203.0.113.99');

    // 3. CORS allowlist
    await request(app.getHttpServer())
      .options('/api/v1/health/live')
      .set('Origin', 'https://crm.example.com')
      .set('Access-Control-Request-Method', 'GET')
      .expect(204);

    // 4. Oversized body (> 1mb -> 413)
    const huge = 'x'.repeat(1_150_000);
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: ownerPhone, password: huge })
      .expect(413);

    // 5. Bounded date range (> 1827 days -> 400) & pagination limit=101 -> 400
    await request(app.getHttpServer())
      .get('/api/v1/transactions')
      .query({ from: '2020-01-01', to: '2026-12-31' })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);
    await request(app.getHttpServer())
      .get('/api/v1/transactions')
      .query({ page: 1, limit: 101 })
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);
  });

  it('B.1: atomically counts parallel failed logins on PostgreSQL without lost updates, enforces lockout at threshold 5, and resets expired lockouts', async () => {
    const targetPhone = phoneOf('6', 1);
    const lockUser = await prisma.user.create({
      data: {
        id: randomUUID(),
        fullName: 'P7 Lock Target',
        phone: targetPhone,
        passwordHash: await argon2.hash(rawPassword, { type: argon2.argon2id }),
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
      },
    });

    // 4 parallel wrong-password attempts (< threshold 5) must increment atomically to exact 4 with zero lost updates
    const batch4 = Array.from({ length: 4 }, () =>
      request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ phone: targetPhone, password: 'WrongPassword!1' }),
    );
    const res4 = await Promise.all(batch4);
    for (const r of res4) {
      expect(r.status).toBe(401);
    }

    const after4 = await prisma.user.findUniqueOrThrow({ where: { id: lockUser.id } });
    expect(after4.failedLoginCount).toBe(4);
    expect(after4.lockedUntil).toBeNull();

    // 5th wrong-password attempt triggers lockout
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: targetPhone, password: 'WrongPassword!1' })
      .expect(401);

    const after5 = await prisma.user.findUniqueOrThrow({ where: { id: lockUser.id } });
    expect(after5.failedLoginCount).toBe(5);
    expect(after5.lockedUntil).not.toBeNull();
    expect(after5.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    // Even valid password fails while locked
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: targetPhone, password: rawPassword })
      .expect(401);

    // Expire lock -> one wrong attempt resets failedLoginCount atomically to 1 (not 6)
    await prisma.user.update({
      where: { id: lockUser.id },
      data: { lockedUntil: new Date(Date.now() - 10_000) },
    });
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: targetPhone, password: 'WrongPassword!2' })
      .expect(401);
    const afterExpiredReset = await prisma.user.findUniqueOrThrow({ where: { id: lockUser.id } });
    expect(afterExpiredReset.failedLoginCount).toBe(1);
    expect(afterExpiredReset.lockedUntil).toBeNull();

    // Valid login resets back to 0
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: targetPhone, password: rawPassword })
      .expect(200);
    const afterSuccess = await prisma.user.findUniqueOrThrow({ where: { id: lockUser.id } });
    expect(afterSuccess.failedLoginCount).toBe(0);
    expect(afterSuccess.lockedUntil).toBeNull();
  });

  it('B.2 & C.2: enforces single-tx refresh rotation under concurrency (1 wins, replay revokes all), rolls back on mid-tx error, and checks Origin/Referer', async () => {
    const raceUser = await prisma.user.create({
      data: {
        id: randomUUID(),
        fullName: 'P7 Refresh Race User',
        phone: phoneOf('7', 1),
        passwordHash: await argon2.hash(rawPassword, { type: argon2.argon2id }),
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
      },
    });
    await prisma.parent.create({ data: { userId: raceUser.id } });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ phone: raceUser.phone, password: rawPassword })
      .expect(200);
    const cookieHeader = (loginRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

    // Untrusted Origin and untrusted Referer rejected before rotation
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', 'https://attacker.example')
      .set('Cookie', cookieHeader)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Referer', 'https://attacker.example/form.html')
      .set('Cookie', cookieHeader)
      .expect(403);

    // Parallel refresh race with identical cookie
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:5173')
        .set('Cookie', cookieHeader),
      request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:5173')
        .set('Cookie', cookieHeader),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    // Replay containment revoked ALL sessions and incremented tokenVersion
    const raceUserAfter = await prisma.user.findUniqueOrThrow({ where: { id: raceUser.id } });
    expect(raceUserAfter.tokenVersion).toBeGreaterThanOrEqual(1);
    const openSessions = await prisma.userSession.count({
      where: { userId: raceUser.id, revokedAt: null },
    });
    expect(openSessions).toBe(0);

    // Mid-transaction rollback safety: fail during token signing after claiming session in tx
    const freshLogin = await authService.login(raceUser.phone, rawPassword, 'jest', '127.0.0.1');
    const signSpy = jest.spyOn(jwt, 'signAsync').mockRejectedValueOnce(new Error('Simulated DB/TX failure'));
    await expect(authService.refresh(freshLogin.tokens.refreshToken, 'jest', '127.0.0.1')).rejects.toThrow(
      'Simulated DB/TX failure',
    );
    signSpy.mockRestore();

    // Original session remains unrevoked because claim + create share one transaction
    const stillUsable = await authService.refresh(freshLogin.tokens.refreshToken, 'jest', '127.0.0.1');
    expect(stillUsable.accessToken).toBeTruthy();
  });

  it('B.3 & B.5 & E.1: PATCH /auth/me phone change requires currentPassword, bumps tokenVersion, closes other sessions, and omits sensitive hashes from DTOs', async () => {
    const meUser = await prisma.user.create({
      data: {
        id: randomUUID(),
        fullName: 'P7 Profile User',
        phone: phoneOf('8', 1),
        passwordHash: await argon2.hash(rawPassword, { type: argon2.argon2id }),
        role: Role.PARENT,
        status: UserStatus.ACTIVE,
      },
    });
    await prisma.parent.create({ data: { userId: meUser.id } });

    const sessA = await authService.login(meUser.phone, rawPassword, 'deviceA', '127.0.0.1');
    const sessB = await authService.login(meUser.phone, rawPassword, 'deviceB', '127.0.0.1');

    // Name-only change needs no password & leaves sessB alive
    const nameRes = await request(app.getHttpServer())
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessA.tokens.accessToken}`)
      .send({ fullName: 'P7 Updated Name' })
      .expect(200);
    expect(nameRes.body.fullName).toBe('P7 Updated Name');
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessB.tokens.accessToken}`)
      .expect(200);

    // Phone change without password -> 400; wrong password -> 401
    const nextPhone = phoneOf('8', 9);
    await request(app.getHttpServer())
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessA.tokens.accessToken}`)
      .send({ phone: nextPhone })
      .expect(400);
    await request(app.getHttpServer())
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessA.tokens.accessToken}`)
      .send({ phone: nextPhone, currentPassword: 'WrongPassword!9' })
      .expect(401);

    // Valid phone change -> 200, increments tokenVersion, revokes other sessions
    const phoneRes = await request(app.getHttpServer())
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessA.tokens.accessToken}`)
      .send({ phone: nextPhone, currentPassword: rawPassword })
      .expect(200);
    expect(phoneRes.body.phone).toBe(nextPhone);
    expect(JSON.stringify(phoneRes.body)).not.toMatch(/passwordHash|refreshTokenHash|tokenVersion/);

    // Old tokens invalidated after tokenVersion bump
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${sessB.tokens.accessToken}`)
      .expect(401);
  });

  it('D.5: verifies Outbox PG lifecycle (rolled-back tx creates 0 events, stale recovery, max-attempt FAILED, parallel SKIP LOCKED)', async () => {
    // 1. Rolled-back transaction creates zero OutboxEvent rows
    const beforeOutbox = await prisma.outboxEvent.count();
    await expect(
      prisma.$transaction(async (tx) => {
        await notificationsService.create(
          {
            userId: ids.parentAUser,
            type: NotificationType.PAYMENT,
            title: 'Rollback test',
            message: 'Should roll back',
            allowSms: true,
          },
          tx,
        );
        throw new Error('Force rollback');
      }),
    ).rejects.toThrow('Force rollback');
    expect(await prisma.outboxEvent.count()).toBe(beforeOutbox);

    // 2. Stale recovery + exhausted FAILED + concurrent SKIP LOCKED across 6 rows
    const staleAt = new Date(Date.now() - 10 * 60_000);
    const staleRetryId = randomUUID();
    const staleExhaustedId = randomUUID();
    await prisma.outboxEvent.createMany({
      data: [
        {
          id: staleRetryId,
          eventType: 'SEND_SMS_NOTIFICATION',
          aggregateType: 'Notification',
          aggregateId: randomUUID(),
          payload: { notificationId: randomUUID() },
          status: OutboxStatus.PROCESSING,
          attemptCount: 1,
          availableAt: staleAt,
        },
        {
          id: staleExhaustedId,
          eventType: 'SEND_SMS_NOTIFICATION',
          aggregateType: 'Notification',
          aggregateId: randomUUID(),
          payload: { notificationId: randomUUID() },
          status: OutboxStatus.PROCESSING,
          attemptCount: 5,
          availableAt: staleAt,
        },
      ],
    });
    await prisma.$executeRaw`
      UPDATE "OutboxEvent" SET "updatedAt" = (${staleAt}::timestamptz AT TIME ZONE 'UTC') WHERE "id" IN (${staleRetryId}::uuid, ${staleExhaustedId}::uuid)
    `;

    const pendingIds = Array.from({ length: 5 }, () => randomUUID());
    await prisma.outboxEvent.createMany({
      data: pendingIds.map((id) => ({
        id,
        eventType: 'SEND_SMS_NOTIFICATION',
        aggregateType: 'Notification',
        aggregateId: randomUUID(),
        payload: { notificationId: randomUUID() },
        status: OutboxStatus.PENDING,
        attemptCount: 0,
        availableAt: staleAt,
      })),
    });

    const claimedIdsA: string[] = [];
    const claimedIdsB: string[] = [];
    const makeWorker = (bucket: string[]) =>
      new OutboxService(prisma, {
        add: jest.fn(async (_name: string, data: OutboxJob) => {
          bucket.push(data.eventId);
        }),
      } as unknown as Queue<OutboxJob>);

    const workerA = makeWorker(claimedIdsA);
    const workerB = makeWorker(claimedIdsB);

    const [resA, resB] = await Promise.all([workerA.dispatchPending(), workerB.dispatchPending()]);
    expect(resA.exhausted + resB.exhausted).toBeGreaterThanOrEqual(1);
    expect(resA.recovered + resB.recovered).toBeGreaterThanOrEqual(1);

    const exhaustedRow = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: staleExhaustedId } });
    expect(exhaustedRow.status).toBe(OutboxStatus.FAILED);

    const allClaimed = [...claimedIdsA, ...claimedIdsB];
    // Disjoint claims — zero event claimed twice
    expect(new Set(allClaimed).size).toBe(allClaimed.length);
    for (const id of [...pendingIds, staleRetryId]) {
      expect(allClaimed).toContain(id);
    }
  });

  it('E.1 & E.3: redacts private document fileKey, enforces document access control, and omits hashes from profile/admin lists', async () => {
    const createdDoc = await request(app.getHttpServer())
      .post(`/api/v1/children/${ids.childA}/documents`)
      .set('Authorization', `Bearer ${parentAToken}`)
      .send({
        name: 'Medical MRI',
        fileKey: `s3://private-bucket/patients/secret-key-${randomUUID()}.pdf`,
        mimeType: 'application/pdf',
        size: 102400,
        type: 'MRI',
      })
      .expect(201);

    expect(createdDoc.body.fileKey).toBeUndefined();
    expect(createdDoc.body.hasFile).toBe(true);
    expect(createdDoc.body.storageProtected).toBe(true);

    const listDocs = await request(app.getHttpServer())
      .get(`/api/v1/children/${ids.childA}/documents`)
      .set('Authorization', `Bearer ${parentAToken}`)
      .expect(200);
    expect(JSON.stringify(listDocs.body)).not.toContain('private-bucket');

    await request(app.getHttpServer())
      .get(`/api/v1/documents/${createdDoc.body.id as string}`)
      .set('Authorization', `Bearer ${parentBToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/v1/documents/not-a-uuid')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(400);

    await request(app.getHttpServer()).get('/api/v1/admins').set('Authorization', `Bearer ${ownerToken}`).expect(410);
    const [meRes, parentsRes, specialistsRes] = await Promise.all([
      request(app.getHttpServer()).get('/api/v1/auth/me').set('Authorization', `Bearer ${ownerToken}`).expect(200),
      request(app.getHttpServer()).get('/api/v1/parents').set('Authorization', `Bearer ${ownerToken}`).expect(200),
      request(app.getHttpServer()).get('/api/v1/specialists').set('Authorization', `Bearer ${ownerToken}`).expect(200),
    ]);
    for (const payload of [meRes.body, parentsRes.body, specialistsRes.body]) {
      expect(JSON.stringify(payload)).not.toMatch(/passwordHash|refreshTokenHash|tokenVersion/);
    }
  });

  it('E.4: auto-generated IDOR & Auth Matrix checks EVERY AppModule route (anonymous -> 401 on non-Public, role -> 403 on owner routes)', async () => {
    const modules = app.get(ModulesContainer);
    const reflector = app.get(Reflector);
    const scanner = new MetadataScanner();
    const dummyUuid = '00000000-0000-4000-8000-000000000001';

    interface DiscoveredRoute {
      method: 'get' | 'post' | 'put' | 'delete' | 'patch';
      path: string;
      isPublic: boolean;
      roles?: Role[];
    }

    const routes: DiscoveredRoute[] = [];
    const methodMap: Partial<Record<RequestMethod, DiscoveredRoute['method']>> = {
      [RequestMethod.GET]: 'get',
      [RequestMethod.POST]: 'post',
      [RequestMethod.PUT]: 'put',
      [RequestMethod.DELETE]: 'delete',
      [RequestMethod.PATCH]: 'patch',
      [RequestMethod.ALL]: 'get',
    };

    for (const mod of modules.values()) {
      for (const wrapper of mod.controllers.values()) {
        const instance = wrapper.instance as Record<string, unknown> | undefined;
        if (!instance || !wrapper.metatype) continue;
        const ctrlPathRaw = (Reflect.getMetadata(PATH_METADATA, wrapper.metatype) as string | undefined) ?? '';
        const ctrlPath = ctrlPathRaw.replace(/^\/+|\/+$/g, '');
        const proto = Object.getPrototypeOf(instance) as object;

        for (const name of scanner.getAllMethodNames(proto)) {
          const handler = instance[name];
          if (typeof handler !== 'function') continue;
          const handlerPathRaw = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
          const reqMethod = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
          if (handlerPathRaw === undefined || reqMethod === undefined) continue;
          const httpMethod = methodMap[reqMethod];
          if (!httpMethod) continue;

          const cleanHandler = handlerPathRaw.replace(/^\/+|\/+$/g, '');
          const joined = [ctrlPath, cleanHandler].filter(Boolean).join('/');
          const fullPath = `/api/v1/${joined}`.replace(/:[a-zA-Z0-9_]+/g, dummyUuid);
          const isPublic = Boolean(
            reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [handler, wrapper.metatype]),
          );
          const roles = reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
            handler,
            wrapper.metatype,
          ]);
          routes.push({ method: httpMethod, path: fullPath, isPublic, roles });
        }
      }
    }

    expect(routes.length).toBeGreaterThanOrEqual(80);
    const protectedRoutes = routes.filter((r) => !r.isPublic);
    expect(protectedRoutes.length).toBeGreaterThanOrEqual(75);

    const server = app.getHttpServer();
    for (const route of protectedRoutes) {
      const anonRes = await request(server)[route.method](route.path);
      if (anonRes.status !== 401) {
        throw new Error(`Expected 401 on anonymous ${route.method.toUpperCase()} ${route.path}, got ${anonRes.status}`);
      }

      if (route.roles && route.roles.length > 0) {
        if (!route.roles.includes(Role.PARENT)) {
          const pRes = await request(server)[route.method](route.path).set('Authorization', `Bearer ${parentAToken}`);
          if (pRes.status !== 403) {
            throw new Error(`Expected 403 for PARENT on ${route.method.toUpperCase()} ${route.path}, got ${pRes.status}`);
          }
        }
        if (!route.roles.includes(Role.SPECIALIST)) {
          const sRes = await request(server)[route.method](route.path).set('Authorization', `Bearer ${specToken}`);
          if (sRes.status !== 403) {
            throw new Error(`Expected 403 for SPECIALIST on ${route.method.toUpperCase()} ${route.path}, got ${sRes.status}`);
          }
        }
      }
    }

    // Cross-family IDOR verification across child/profile portals
    await request(server).get(`/api/v1/children/${ids.childB}`).set('Authorization', `Bearer ${parentAToken}`).expect(403);
    await request(server).get(`/api/v1/parents/${ids.parentB}`).set('Authorization', `Bearer ${parentAToken}`).expect(403);
    await request(server).get(`/api/v1/children/${ids.childB}/consents`).set('Authorization', `Bearer ${parentAToken}`).expect(403);
  });

  it('C.1 login rate-limiting: ConfiguredThrottlerGuard returns 429 after exceeding LOGIN_THROTTLE_LIMIT', async () => {
    const prevLimit = process.env.LOGIN_THROTTLE_LIMIT;
    process.env.LOGIN_THROTTLE_LIMIT = '2';
    const limitedModule = await Test.createTestingModule({
      imports: [AppModuleClass],
    }).compile();
    const limitedApp = limitedModule.createNestApplication();
    limitedApp.setGlobalPrefix('api/v1');
    await limitedApp.init();

    try {
      await request(limitedApp.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ phone: ownerPhone, password: 'WrongPassword!1' })
        .expect(401);
      await request(limitedApp.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ phone: ownerPhone, password: 'WrongPassword!1' })
        .expect(401);
      await request(limitedApp.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ phone: ownerPhone, password: 'WrongPassword!1' })
        .expect(429);
    } finally {
      await limitedApp.close();
      if (prevLimit === undefined) delete process.env.LOGIN_THROTTLE_LIMIT;
      else process.env.LOGIN_THROTTLE_LIMIT = prevLimit;
    }
  });
});
