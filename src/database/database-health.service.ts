import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

export interface MigrationHealthStatus {
  healthy: boolean;
  appliedCount: number;
  unfinishedCount: number;
  pendingCount: number;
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

  private resolveMigrationsDir(): string | null {
    const candidates = [
      path.resolve(process.cwd(), 'prisma', 'migrations'),
      path.resolve(__dirname, '..', '..', 'prisma', 'migrations'),
    ];
    for (const dir of candidates) {
      if (fs.existsSync(dir)) return dir;
    }
    return null;
  }

  private listDiskMigrationNames(): string[] | null {
    const dir = this.resolveMigrationsDir();
    if (!dir) return null;
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'migration.sql')))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return null;
    }
  }

  async getMigrationStatus(): Promise<MigrationHealthStatus> {
    try {
      const rows = await this.prisma.$queryRaw<
        Array<{ migrationName: string; finishedAt: Date | null; rolledBackAt: Date | null }>
      >(Prisma.sql`
        SELECT
          migration_name AS "migrationName",
          finished_at AS "finishedAt",
          rolled_back_at AS "rolledBackAt"
        FROM "_prisma_migrations"
      `);
      const appliedNames = new Set(
        rows
          .filter((row) => row.finishedAt !== null && row.rolledBackAt === null)
          .map((row) => row.migrationName),
      );
      const unfinishedCount = rows.filter(
        (row) => row.finishedAt === null && row.rolledBackAt === null,
      ).length;
      const diskMigrations = this.listDiskMigrationNames();
      const pendingCount = diskMigrations
        ? diskMigrations.filter((name) => !appliedNames.has(name)).length
        : 0;
      const appliedCount = appliedNames.size;
      return {
        healthy: appliedCount > 0 && unfinishedCount === 0 && pendingCount === 0,
        appliedCount,
        unfinishedCount,
        pendingCount,
      };
    } catch {
      return { healthy: false, appliedCount: 0, unfinishedCount: 1, pendingCount: 0 };
    }
  }
}
