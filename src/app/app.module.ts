import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import configuration, { AppConfiguration } from '../config/configuration';
import { environmentSchema } from '../config/env.validation';
import { PrismaModule } from '../database/prisma.module';
import { GlobalExceptionFilter } from '../common/filters/global-exception.filter';
import { ConfiguredThrottlerGuard } from '../common/guards/configured-throttler.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { IdempotencyModule } from '../common/idempotency/idempotency.module';
import { RequestIdMiddleware } from '../common/middleware/request-id.middleware';
import { InfrastructureModule } from '../infrastructure/infrastructure.module';
import { RetiredRoutesController } from '../common/controllers/retired-routes.controller';
import { AuthModule } from '../modules/auth/auth.module';
import { ProfilesModule } from '../modules/profiles/profiles.module';
import { ChildrenModule } from '../modules/children/children.module';
import { ServicesModule } from '../modules/services/services.module';
import { NotificationsModule } from '../modules/notifications/notifications.module';
import { FinanceModule } from '../modules/finance/finance.module';
import { ClinicalModule } from '../modules/clinical/clinical.module';
import { HealthModule } from '../modules/health/health.module';
import { PlatformModule } from '../modules/platform/platform.module';
import { PortalsModule } from '../modules/portals/portals.module';
import { AnalyticsModule } from '../modules/analytics/analytics.module';
import { ReportsModule } from '../modules/reports/reports.module';
import { ReportingModule } from '../modules/reporting/reporting.module';
import { AdminsModule } from '../modules/admins/admins.module';
import { AppointmentsModule } from '../modules/appointments/appointments.module';
import { ServiceAssignmentsModule } from '../modules/service-assignments/service-assignments.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === 'test',
      load: [configuration],
      validationSchema: environmentSchema,
      validationOptions: { abortEarly: false },
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfiguration>) => [
        {
          ttl: config.getOrThrow('throttle.ttl', { infer: true }),
          limit: config.getOrThrow('throttle.limit', { infer: true }),
        },
      ],
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    IdempotencyModule,
    InfrastructureModule.forRoot(),
    AuthModule,
    ProfilesModule,
    ChildrenModule,
    ServicesModule,
    NotificationsModule,
    FinanceModule,
    ClinicalModule,
    HealthModule,
    PlatformModule,
    PortalsModule,
    ReportingModule,
    AnalyticsModule,
    ReportsModule,
    AdminsModule,
    AppointmentsModule,
    ServiceAssignmentsModule,
  ],
  controllers: [RetiredRoutesController],
  providers: [
    { provide: APP_GUARD, useClass: ConfiguredThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
