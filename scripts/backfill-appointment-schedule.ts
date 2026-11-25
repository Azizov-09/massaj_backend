import { ChildParent, PrismaClient } from '@prisma/client';
import { assertSafeCliTarget } from './lib/cli-guard';

export const TASHKENT_TIMEZONE = 'Asia/Tashkent';

export interface AppointmentScheduleCandidate {
  id: string;
  childId: string;
  parentId: string;
  startAt: Date | null;
  scheduledDate: Date | null;
  timezone: string;
}

export interface BlockedAppointmentScheduleItem {
  appointmentId: string;
  childId: string;
  currentParentId: string;
  reason: string;
}

export interface ResolvedAppointmentSchedulePatch {
  appointmentId: string;
  parentId: string;
  scheduledDate: Date;
  timezone: string;
}

export function toTashkentCalendarDateUtc(date: Date): Date {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: TASHKENT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return new Date(`${formatted}T00:00:00.000Z`);
}

export function planAppointmentScheduleBackfill(
  appointments: readonly AppointmentScheduleCandidate[],
  childParents: ReadonlyArray<Pick<ChildParent, 'childId' | 'parentId' | 'isPrimary'>>,
): {
  updates: ResolvedAppointmentSchedulePatch[];
  blocked: BlockedAppointmentScheduleItem[];
  skippedAlreadyScheduled: number;
} {
  const linksByChild = new Map<string, Array<{ parentId: string; isPrimary: boolean }>>();
  for (const link of childParents) {
    const existing = linksByChild.get(link.childId) ?? [];
    existing.push({ parentId: link.parentId, isPrimary: link.isPrimary });
    linksByChild.set(link.childId, existing);
  }

  const updates: ResolvedAppointmentSchedulePatch[] = [];
  const blocked: BlockedAppointmentScheduleItem[] = [];
  let skippedAlreadyScheduled = 0;

  for (const appt of appointments) {
    if (appt.startAt === null || appt.scheduledDate !== null) {
      skippedAlreadyScheduled += 1;
      continue;
    }

    const links = linksByChild.get(appt.childId) ?? [];
    let resolvedParentId: string | null = null;
    if (links.length === 1) {
      resolvedParentId = links[0]?.parentId ?? null;
    } else if (links.length > 1) {
      const primaries = links.filter((l) => l.isPrimary);
      if (primaries.length === 1) {
        resolvedParentId = primaries[0]?.parentId ?? null;
      }
    }

    if (!resolvedParentId) {
      blocked.push({
        appointmentId: appt.id,
        childId: appt.childId,
        currentParentId: appt.parentId,
        reason:
          links.length === 0
            ? 'No ChildParent guardian link found; refusing to assume parentId'
            : `Ambiguous guardians (${links.length} ChildParent rows without single isPrimary=true); manual resolution required`,
      });
      continue;
    }

    updates.push({
      appointmentId: appt.id,
      parentId: resolvedParentId,
      scheduledDate: toTashkentCalendarDateUtc(appt.startAt),
      timezone: TASHKENT_TIMEZONE,
    });
  }

  return { updates, blocked, skippedAlreadyScheduled };
}

export async function backfillAppointmentSchedule(prisma: PrismaClient, apply: boolean) {
  const [candidates, allLinks] = await Promise.all([
    prisma.appointment.findMany({
      where: { startAt: { not: null }, scheduledDate: null },
      select: {
        id: true,
        childId: true,
        parentId: true,
        startAt: true,
        scheduledDate: true,
        timezone: true,
      },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
    }),
    prisma.childParent.findMany({
      select: { childId: true, parentId: true, isPrimary: true },
      orderBy: [{ childId: 'asc' }, { parentId: 'asc' }],
    }),
  ]);

  const plan = planAppointmentScheduleBackfill(candidates, allLinks);

  if (apply && plan.updates.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const patch of plan.updates) {
        await tx.appointment.update({
          where: { id: patch.appointmentId },
          data: {
            scheduledDate: patch.scheduledDate,
            timezone: patch.timezone,
            parentId: patch.parentId,
          },
        });
      }
    });
  }

  return {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    candidateCount: candidates.length,
    updatedCount: plan.updates.length,
    blockedCount: plan.blocked.length,
    skippedAlreadyScheduled: plan.skippedAlreadyScheduled,
    blocked: plan.blocked,
    updates: plan.updates.map((u) => ({
      appointmentId: u.appointmentId,
      parentId: u.parentId,
      scheduledDate: u.scheduledDate.toISOString().slice(0, 10),
      timezone: u.timezone,
    })),
  };
}

async function main(): Promise<void> {
  const cli = assertSafeCliTarget(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    const summary = await backfillAppointmentSchedule(prisma, cli.apply);
    process.stdout.write(
      `${JSON.stringify({ database: cli.databaseName, host: cli.host, ...summary }, null, 2)}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'backfill-appointment-schedule failed'}\n`,
    );
    process.exitCode = 1;
  });
}
