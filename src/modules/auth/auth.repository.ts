import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma, UserStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

const userIdentityInclude = {
  specialist: { select: { id: true, status: true } },
  parent: { select: { id: true } },
} satisfies Prisma.UserInclude;

export type UserWithIdentities = Prisma.UserGetPayload<{ include: typeof userIdentityInclude }>;

@Injectable()
export class AuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  findUserByPhone(phone: string): Promise<UserWithIdentities | null> {
    return this.prisma.user.findUnique({ where: { phone }, include: userIdentityInclude });
  }

  findUserById(id: string): Promise<UserWithIdentities | null> {
    return this.prisma.user.findUnique({ where: { id }, include: userIdentityInclude });
  }

  updateUser(id: string, data: Prisma.UserUpdateInput): Promise<UserWithIdentities> {
    return this.prisma.user.update({ where: { id }, data, include: userIdentityInclude });
  }

  /**
   * Atomically increments failedLoginCount in a single PostgreSQL UPDATE statement.
   * Resets stale expired lockouts to 1 instead of suffering read-modify-write lost updates.
   */
  async incrementLoginFailure(
    userId: string,
    now: Date,
    maxFailures: number,
    lockoutMs: number,
  ): Promise<{ failedLoginCount: number; lockedUntil: Date | null }> {
    const lockUntil = new Date(now.getTime() + lockoutMs);
    const nowUtc = Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')`;
    const lockUntilUtc = Prisma.sql`(${lockUntil}::timestamptz AT TIME ZONE 'UTC')`;
    const rows = await this.prisma.$queryRaw<
      Array<{ failedLoginCount: number; lockedUntil: Date | null }>
    >(Prisma.sql`
      UPDATE "User"
      SET
        "failedLoginCount" = CASE
          WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= ${nowUtc} THEN 1
          ELSE "failedLoginCount" + 1
        END,
        "lockedUntil" = CASE
          WHEN (
            CASE
              WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= ${nowUtc} THEN 1
              ELSE "failedLoginCount" + 1
            END
          ) >= ${maxFailures} THEN ${lockUntilUtc}
          ELSE NULL
        END
      WHERE "id" = ${userId}::uuid
      RETURNING "failedLoginCount", "lockedUntil"
    `);
    return rows[0] ?? { failedLoginCount: maxFailures, lockedUntil: lockUntil };
  }

  /**
   * Resets failure counters on successful login only if the account is active and unlocked.
   */
  async recordLoginSuccess(userId: string, now: Date): Promise<UserWithIdentities> {
    const claimed = await this.prisma.user.updateMany({
      where: {
        id: userId,
        status: UserStatus.ACTIVE,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
      data: {
        failedLoginCount: 0,
        lockedUntil: null,
        lastLoginAt: now,
      },
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException('Invalid phone or password');
    }
    const updated = await this.findUserById(userId);
    if (!updated) {
      throw new UnauthorizedException('Invalid phone or password');
    }
    return updated;
  }
}
