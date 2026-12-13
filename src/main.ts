import 'reflect-metadata';
import { ClassSerializerInterceptor, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory, Reflector } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app/app.module';
import { AppConfiguration } from './config/configuration';
import { PrismaService } from './database/prisma.service';
import { seedSuperAdmin } from './database/super-admin.seed';
import {
  buildApiHelmetMiddleware,
  buildCorsOptions,
  buildSwaggerHelmetMiddleware,
} from './common/utils/http-config.util';
import { redactErrorMessage } from './common/utils/redaction.util';
import { completeResponseContracts } from './common/openapi/document';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  const configService = app.get<ConfigService<AppConfiguration>>(ConfigService);
  const trustProxy = configService.getOrThrow('trustProxy', { infer: true });
  const bodyLimit = configService.getOrThrow('requestBodyLimit', { infer: true });
  const swaggerEnabled = configService.getOrThrow('features.swaggerEnabled', { infer: true });
  const port = configService.getOrThrow('port', { infer: true });
  const host = configService.getOrThrow('host', { infer: true });

  app.set('trust proxy', trustProxy);
  app.useBodyParser('json', { limit: bodyLimit });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });
  app.setGlobalPrefix('api/v1');

  // Strict CSP for all API routes; relaxed inline-script/style CSP scoped solely to /api/docs
  const apiHelmet = buildApiHelmetMiddleware();
  const swaggerHelmet = swaggerEnabled ? buildSwaggerHelmetMiddleware() : apiHelmet;
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (swaggerEnabled && (req.path === '/api/docs' || req.path.startsWith('/api/docs/'))) {
      return swaggerHelmet(req, res, next);
    }
    return apiHelmet(req, res, next);
  });

  app.use(cookieParser());
  app.enableCors(buildCorsOptions());

  // Strict Global Validation Pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  // Global serializer: strips @Exclude() fields (e.g. passwordHash, tokenVersion)
  // from ALL response entities automatically — critical security layer
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));

  // Complete OpenAPI / Swagger Specification
  const config = new DocumentBuilder()
    .setTitle("Children's Massage & Rehabilitation CRM API")
    .setDescription(
      'Enterprise-grade, secure RESTful API backend for pediatric massage therapy, physical rehabilitation, scheduling, financial ledger, and parent portal.',
    )
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'Authorization',
        description: 'Enter your JWT access token (Bearer <token>)',
        in: 'header',
      },
      'bearer',
    )
    .addCookieAuth('refresh_token', {
      type: 'apiKey',
      in: 'cookie',
      name: 'refresh_token',
      description: 'HttpOnly cryptographic refresh cookie',
    })
    .addTag('Authentication', 'Login, token refresh, multi-device logout, and password change')
    .addTag('Admins', 'Administrator account management — create, list, update, archive (SUPER_ADMIN only)')
    .addTag('Profiles', 'Admin, Specialist, and Parent account profile operations')
    .addTag('Children', 'Child records, intake profiles, and parental custody delegation')
    .addTag('Appointments', 'Course scheduling, calendar visibility, and appointment lifecycle')
    .addTag('Service Assignments', 'Service course assignments, session capacity, and extensions')
    .addTag('Clinical Records', 'Clinical assessments, attendance, and developmental progress')
    .addTag('Finance', 'Payments, balance calculations, refunds, and double-entry ledger transactions')
    .addTag('Services', 'Clinic therapy service catalog, duration, and price tiers')
    .addTag('Role Portals', 'Dedicated role-specific portals for parents and specialists')
    .addTag('Platform', 'Medical consents, document uploads, system settings, and audit logs')
    .addTag('Analytics', 'Executive KPIs, revenue trends, occupancy, and retention metrics')
    .addTag('Reports', 'Detailed administrative and clinical reporting')
    .addTag('Notifications', 'In-app notification feeds, preference management, and delivery analytics')
    .addTag('Health Probes', 'PostgreSQL and Redis liveness and readiness probes')
    .build();

  if (swaggerEnabled) {
    const document = completeResponseContracts(SwaggerModule.createDocument(app, config));
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
        docExpansion: 'none',
        filter: true,
      },
    });
  }

  const prisma = app.get(PrismaService);
  prisma.enableShutdownHooks(app);

  // Runtime startup never auto-seeds demo/mock data; it only ensures the explicit
  // env-configured SUPER_ADMIN bootstrap when SUPER_ADMIN_* secrets are provided.
  try {
    await seedSuperAdmin(prisma);
  } catch (err) {
    logger.error(`[SuperAdminSeed] Error during initial super admin seed check: ${redactErrorMessage(err)}`);
  }

  await app.listen(port, host);
  logger.log(`Server listening on port ${port} (trustProxy=${String(trustProxy)})`);
  if (swaggerEnabled) logger.log(`Swagger documentation available at http://localhost:${port}/api/docs`);
}

bootstrap().catch((err: unknown) => {
  const logger = new Logger('Bootstrap');
  logger.error(`Fatal startup error: ${redactErrorMessage(err)}`);
  process.exit(1);
});
