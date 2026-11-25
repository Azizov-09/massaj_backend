import { PrismaClient, Role, SpecialistStatus, UserStatus } from '@prisma/client';
import { assertSafeCliTarget, assertUuid, getStringFlag } from './lib/cli-guard';

export interface LinkOwnerSpecialistInput {
  ownerUserId: string;
  specialization?: string;
  experienceYears: number;
  workingDays: number[];
  bio?: string;
  apply: boolean;
}

export function parseWorkingDaysOption(raw: string | undefined): number[] {
  if (raw === undefined) {
    return [1, 2, 3, 4, 5, 6, 7];
  }
  const rawParts = raw.split(',');
  const parts = rawParts
    .map((item) => Number(item.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7);
  const unique = Array.from(new Set(parts)).sort((a, b) => a - b);
  if (unique.length === 0 || parts.length !== rawParts.length) {
    throw new Error('--working-days must be comma-separated ISO weekdays between 1 and 7');
  }
  return unique;
}

export async function linkOwnerSpecialist(
  prisma: PrismaClient,
  input: LinkOwnerSpecialistInput,
) {
  const user = await prisma.user.findUnique({
    where: { id: input.ownerUserId },
    select: { id: true, fullName: true, role: true, status: true },
  });

  if (!user) {
    return {
      status: 'BLOCKED' as const,
      reason: `User ${input.ownerUserId} not found (strict ID lookup only; never matches by name/phone)`,
    };
  }
  if (user.role !== Role.SUPER_ADMIN && user.role !== Role.ADMIN) {
    return {
      status: 'BLOCKED' as const,
      reason: `User ${user.id} has role ${user.role}; expected SUPER_ADMIN or ADMIN`,
    };
  }
  if (user.status !== UserStatus.ACTIVE) {
    return {
      status: 'BLOCKED' as const,
      reason: `Owner user ${user.id} has non-ACTIVE status ${user.status}`,
    };
  }

  const existing = await prisma.specialist.findUnique({
    where: { userId: user.id },
    select: { id: true, specialization: true, status: true },
  });
  if (existing) {
    if (existing.status !== SpecialistStatus.ACTIVE) {
      return {
        status: 'BLOCKED' as const,
        reason: `Specialist ${existing.id} is already linked to ${user.id} but status is ${existing.status}`,
      };
    }
    return {
      status: 'ALREADY_LINKED' as const,
      mode: input.apply ? 'APPLY' : 'DRY_RUN',
      ownerUserId: user.id,
      specialistId: existing.id,
    };
  }

  const specialization = input.specialization?.trim() ?? '';
  if (specialization.length < 2 || specialization.length > 250) {
    return {
      status: 'BLOCKED' as const,
      reason:
        'Missing or invalid --specialization (2..250 chars required for Specialist.specialization; refusing to fabricate value)',
    };
  }

  if (!input.apply) {
    return {
      status: 'READY_TO_CREATE' as const,
      mode: 'DRY_RUN',
      ownerUserId: user.id,
      plannedSpecialist: {
        userId: user.id,
        specialization,
        experienceYears: input.experienceYears,
        workingDays: input.workingDays,
        bio: input.bio ?? null,
        status: SpecialistStatus.ACTIVE,
      },
    };
  }

  const created = await prisma.$transaction(async (tx) => {
    const insideTx = await tx.specialist.findUnique({
      where: { userId: user.id },
      select: { id: true, status: true },
    });
    if (insideTx) {
      return { specialistId: insideTx.id, created: false as const };
    }
    const row = await tx.specialist.create({
      data: {
        userId: user.id,
        specialization,
        experienceYears: input.experienceYears,
        workingDays: input.workingDays,
        bio: input.bio ?? null,
        status: SpecialistStatus.ACTIVE,
      },
      select: { id: true },
    });
    await tx.activityLog.create({
      data: {
        userId: user.id,
        action: 'OWNER_SPECIALIST_LINKED',
        entity: 'Specialist',
        entityId: row.id,
        description: `Linked owner user ${user.id} to specialist profile ${row.id} via guarded backfill CLI`,
      },
    });
    return { specialistId: row.id, created: true as const };
  });

  return {
    status: created.created ? ('CREATED' as const) : ('ALREADY_LINKED' as const),
    mode: 'APPLY',
    ownerUserId: user.id,
    specialistId: created.specialistId,
  };
}

async function main(): Promise<void> {
  const cli = assertSafeCliTarget(process.argv.slice(2));
  const ownerUserId = assertUuid(getStringFlag(cli.flags, 'owner-user-id'), 'owner-user-id');
  const rawExp = getStringFlag(cli.flags, 'experience-years');
  const experienceYears = rawExp === undefined ? 0 : Number(rawExp);
  if (!Number.isInteger(experienceYears) || experienceYears < 0 || experienceYears > 80) {
    throw new Error('--experience-years must be an integer between 0 and 80');
  }
  const workingDays = parseWorkingDaysOption(getStringFlag(cli.flags, 'working-days'));
  const specialization = getStringFlag(cli.flags, 'specialization');
  const bio = getStringFlag(cli.flags, 'bio');

  const prisma = new PrismaClient();
  try {
    const result = await linkOwnerSpecialist(prisma, {
      ownerUserId,
      specialization,
      experienceYears,
      workingDays,
      bio,
      apply: cli.apply,
    });
    process.stdout.write(
      `${JSON.stringify({ database: cli.databaseName, host: cli.host, ...result }, null, 2)}\n`,
    );
    if (result.status === 'BLOCKED') {
      process.exitCode = 2;
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'link-owner-specialist failed'}\n`);
    process.exitCode = 1;
  });
}
