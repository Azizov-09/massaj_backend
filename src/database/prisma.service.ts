import { INestApplication, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { AppConfiguration } from '../config/configuration';
import { redactErrorMessage } from '../common/utils/redaction.util';

export interface DbPoolTimeoutOptions {
  connectTimeoutS?: number;
  poolTimeoutS?: number;
  poolLimit?: number;
  statementTimeoutMs?: number;
}

export function buildPrismaDatasourceUrl(
  rawUrl: string | undefined,
  options: DbPoolTimeoutOptions = {},
): string | undefined {
  if (!rawUrl || (!rawUrl.startsWith('postgresql://') && !rawUrl.startsWith('postgres://'))) {
    return rawUrl;
  }
  const url = new URL(rawUrl);
  if (!url.searchParams.has('connect_timeout')) {
    url.searchParams.set('connect_timeout', String(options.connectTimeoutS ?? 10));
  }
  if (!url.searchParams.has('pool_timeout')) {
    url.searchParams.set('pool_timeout', String(options.poolTimeoutS ?? 10));
  }
  if (!url.searchParams.has('connection_limit')) {
    url.searchParams.set('connection_limit', String(options.poolLimit ?? 10));
  }
  if (!url.searchParams.has('options') && options.statementTimeoutMs !== undefined) {
    url.searchParams.set('options', `-c statement_timeout=${Math.trunc(options.statementTimeoutMs)}`);
  }
  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly statementTimeoutMs: number;
  private shutdownRegistered = false;

  constructor(@Optional() config?: ConfigService<AppConfiguration>) {
    const dbConfig = config?.get('db', { infer: true });
    const connectTimeoutS = dbConfig?.connectTimeoutS ?? Number(process.env.DB_CONNECT_TIMEOUT_S ?? 10);
    const poolTimeoutS = dbConfig?.poolTimeoutS ?? Number(process.env.DB_POOL_TIMEOUT_S ?? 10);
    const poolLimit = dbConfig?.poolLimit ?? Number(process.env.DB_POOL_LIMIT ?? 10);
    const statementTimeoutMs = dbConfig?.statementTimeoutMs ?? Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 15000);
    const txMaxWaitMs = dbConfig?.txMaxWaitMs ?? Number(process.env.TX_MAX_WAIT_MS ?? 5000);
    const txTimeoutMs = dbConfig?.txTimeoutMs ?? Number(process.env.TX_TIMEOUT_MS ?? 15000);

    const datasourceUrl = buildPrismaDatasourceUrl(process.env.DATABASE_URL, {
      connectTimeoutS,
      poolTimeoutS,
      poolLimit,
      statementTimeoutMs,
    });

    super({
      ...(datasourceUrl ? { datasourceUrl } : {}),
      transactionOptions: {
        maxWait: txMaxWaitMs,
        timeout: txTimeoutMs,
      },
    });
    this.statementTimeoutMs = statementTimeoutMs;
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    try {
      await this.$executeRawUnsafe(`SET statement_timeout = ${Math.trunc(this.statementTimeoutMs)}`);
    } catch (error) {
      this.logger.warn(`Failed to configure session statement_timeout: ${redactErrorMessage(error)}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  enableShutdownHooks(app: INestApplication): void {
    if (this.shutdownRegistered) return;
    this.shutdownRegistered = true;
    let closing = false;
    const shutdown = (signal: string) => {
      if (closing) return;
      closing = true;
      this.logger.log(`Received ${signal}; closing Nest application and DB connections gracefully...`);
      void app.close();
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  }
}
