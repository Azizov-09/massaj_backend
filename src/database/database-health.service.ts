import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

export interface MigrationHealthStatus {
  healthy: boolean;
  appliedCount: number;
  unfinishedCount: number;
}

@Injectable()
export class DatabaseHealthService {
  constructor(private readonly prisma: PrismaService) {}

  async isConnected(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw(Prisma.sql`SELECT 1`);
      return true;
    } catch {
      return false;
    }
  }

  async getMigrationStatus(): Promise<MigrationHealthStatus> {
    try {
      const rows = await this.prisma.$queryRaw<
        Array<{ appliedCount: number; unfinishedCount: number }>
      >(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::int AS "appliedCount",
          COUNT(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)::int AS "unfinishedCount"
        FROM "_prisma_migrations"
      `);
      const row = rows[0];
      const appliedCount = row?.appliedCount ?? 0;
      const unfinishedCount = row?.unfinishedCount ?? 0;
      return {
        healthy: appliedCount > 0 && unfinishedCount === 0,
        appliedCount,
        unfinishedCount,
      };
    } catch {
      return { healthy: false, appliedCount: 0, unfinishedCount: 1 };
    }
  }
}
