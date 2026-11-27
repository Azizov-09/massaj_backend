import {
  AppointmentStatus,
  AppointmentBillingStatus,
  AttendanceStatus,
  PrismaClient,
  TransactionDirection,
  TransactionType,
} from '@prisma/client';
import { assertSafeCliTarget } from './lib/cli-guard';

export interface BillingStateBackfillAppointmentRow {
  id: string;
  parentId: string;
  status: AppointmentStatus;
  hasBillingState: boolean;
  attendanceStatus?: AttendanceStatus | null;
  attendanceRowStatus?: AttendanceStatus | null;
  priceSnapshot?: number | null;
  assignmentPriceSnapshot?: number | null;
}

export interface BillingStateBackfillTxRow {
  id: string;
  appointmentId: string | null;
  parentId: string | null;
  type: TransactionType;
  direction: TransactionDirection;
  amount: number;
  reversesId: string | null;
  createdAt: Date;
}

export interface BillingStateBackfillCreateItem {
  appointmentId: string;
  status: AppointmentBillingStatus;
  activeChargeTransactionId: string;
  lastTransactionId: string;
  chargedAmount: number;
}

export interface BillingStateBackfillBlockedItem {
  appointmentId: string;
  reason: string;
  transactionIds: string[];
}

export type BillingStateReviewCategory =
  | 'PRESENT_NO_BILLING_STATE_NO_CHARGE'
  | 'COMPLETED_WITHOUT_ATTENDANCE_NO_CHARGE'
  | 'LEGACY_ZERO_PRICE_UNVERIFIED';

export interface BillingStateBackfillReviewItem {
  appointmentId: string;
  status: AppointmentStatus;
  attendanceStatus: AttendanceStatus | null;
  attendanceRowStatus: AttendanceStatus | null;
  effectivePriceSnapshot: number | null;
  classification: BillingStateReviewCategory;
  reason: string;
}

export function planBillingStateBackfill(
  appointments: readonly BillingStateBackfillAppointmentRow[],
  transactions: readonly BillingStateBackfillTxRow[],
): {
  creates: BillingStateBackfillCreateItem[];
  blocked: BillingStateBackfillBlockedItem[];
  reviewRequired: BillingStateBackfillReviewItem[];
  skippedExisting: number;
  skippedNoCharges: number;
} {
  const txsByAppt = new Map<string, BillingStateBackfillTxRow[]>();
  for (const tx of transactions) {
    if (!tx.appointmentId || tx.type !== TransactionType.SESSION_CHARGE) {
      continue;
    }
    const list = txsByAppt.get(tx.appointmentId) ?? [];
    list.push(tx);
    txsByAppt.set(tx.appointmentId, list);
  }

  const creates: BillingStateBackfillCreateItem[] = [];
  const blocked: BillingStateBackfillBlockedItem[] = [];
  const reviewRequired: BillingStateBackfillReviewItem[] = [];
  let skippedExisting = 0;
  let skippedNoCharges = 0;

  for (const appt of appointments) {
    if (appt.hasBillingState) {
      skippedExisting += 1;
      continue;
    }

    const apptTxs = txsByAppt.get(appt.id) ?? [];
    if (apptTxs.length === 0) {
      const attendedOutcome =
        appt.attendanceStatus === AttendanceStatus.PRESENT ||
        appt.attendanceStatus === AttendanceStatus.LATE ||
        appt.attendanceRowStatus === AttendanceStatus.PRESENT ||
        appt.attendanceRowStatus === AttendanceStatus.LATE;
      const isCompletedStatus = appt.status === AppointmentStatus.COMPLETED;

      if (!attendedOutcome && !isCompletedStatus) {
        skippedNoCharges += 1;
        continue;
      }

      const effectivePrice = appt.priceSnapshot ?? appt.assignmentPriceSnapshot ?? null;
      if (effectivePrice === 0) {
        reviewRequired.push({
          appointmentId: appt.id,
          status: appt.status,
          attendanceStatus: appt.attendanceStatus ?? null,
          attendanceRowStatus: appt.attendanceRowStatus ?? null,
          effectivePriceSnapshot: 0,
          classification: 'LEGACY_ZERO_PRICE_UNVERIFIED',
          reason:
            'Zero-price completed/present appointment has no AppointmentBillingState; FREE state is never inferred without manual verification',
        });
      } else if (attendedOutcome) {
        reviewRequired.push({
          appointmentId: appt.id,
          status: appt.status,
          attendanceStatus: appt.attendanceStatus ?? null,
          attendanceRowStatus: appt.attendanceRowStatus ?? null,
          effectivePriceSnapshot: effectivePrice,
          classification: 'PRESENT_NO_BILLING_STATE_NO_CHARGE',
          reason:
            'PRESENT/LATE appointment has no AppointmentBillingState and no SESSION_CHARGE; missing charge/waiver requires manual review',
        });
      } else {
        reviewRequired.push({
          appointmentId: appt.id,
          status: appt.status,
          attendanceStatus: appt.attendanceStatus ?? null,
          attendanceRowStatus: appt.attendanceRowStatus ?? null,
          effectivePriceSnapshot: effectivePrice,
          classification: 'COMPLETED_WITHOUT_ATTENDANCE_NO_CHARGE',
          reason:
            'Appointment status is COMPLETED without PRESENT attendance outcome or SESSION_CHARGE; requires manual classification before backfill',
        });
      }
      continue;
    }

    const txIds = apptTxs.map((t) => t.id);

    const invalidShape = apptTxs.some(
      (t) =>
        t.amount <= 0 ||
        t.parentId !== appt.parentId ||
        (t.direction === TransactionDirection.IN && !t.reversesId) ||
        (t.direction === TransactionDirection.OUT && t.reversesId !== null),
    );
    if (invalidShape) {
      blocked.push({
        appointmentId: appt.id,
        reason: 'Malformed or mismatched SESSION_CHARGE ledger row(s) for appointment',
        transactionIds: txIds,
      });
      continue;
    }

    const outgoing = apptTxs.filter((t) => t.direction === TransactionDirection.OUT);
    const outgoingIds = new Set(outgoing.map((t) => t.id));
    const reversals = apptTxs.filter((t) => t.direction === TransactionDirection.IN);

    const reversedTargetIds = new Set<string>();
    let reversalCorrupt = false;
    for (const rev of reversals) {
      if (!rev.reversesId || !outgoingIds.has(rev.reversesId) || reversedTargetIds.has(rev.reversesId)) {
        reversalCorrupt = true;
        break;
      }
      reversedTargetIds.add(rev.reversesId);
    }
    if (reversalCorrupt) {
      blocked.push({
        appointmentId: appt.id,
        reason: 'Orphan or duplicate reversal reference inside SESSION_CHARGE history',
        transactionIds: txIds,
      });
      continue;
    }

    const activeUnreversed = outgoing.filter((t) => !reversedTargetIds.has(t.id));
    if (activeUnreversed.length > 1) {
      blocked.push({
        appointmentId: appt.id,
        reason: `Ambiguous multiple (${activeUnreversed.length}) unreversed SESSION_CHARGE rows`,
        transactionIds: activeUnreversed.map((t) => t.id),
      });
      continue;
    }

    if (activeUnreversed.length === 0) {
      blocked.push({
        appointmentId: appt.id,
        reason: 'SESSION_CHARGE history exists without any active unreversed charge; manual state verification required',
        transactionIds: txIds,
      });
      continue;
    }

    if (appt.status === AppointmentStatus.CANCELLED) {
      blocked.push({
        appointmentId: appt.id,
        reason: 'Appointment is CANCELLED while an unreversed SESSION_CHARGE exists',
        transactionIds: txIds,
      });
      continue;
    }

    const activeCharge = activeUnreversed[0]!;
    const lastTx = apptTxs[apptTxs.length - 1]!;
    creates.push({
      appointmentId: appt.id,
      status: AppointmentBillingStatus.CHARGED,
      activeChargeTransactionId: activeCharge.id,
      lastTransactionId: lastTx.id,
      chargedAmount: activeCharge.amount,
    });
  }

  return { creates, blocked, reviewRequired, skippedExisting, skippedNoCharges };
}

export async function backfillBillingState(prisma: PrismaClient, apply: boolean) {
  const [appointments, chargeTxs] = await Promise.all([
    prisma.appointment.findMany({
      where: {
        OR: [
          { billingState: { isNot: null } },
          { transactions: { some: { type: TransactionType.SESSION_CHARGE } } },
          { status: AppointmentStatus.COMPLETED },
          { attendanceStatus: { in: [AttendanceStatus.PRESENT, AttendanceStatus.LATE] } },
          { attendance: { is: { status: { in: [AttendanceStatus.PRESENT, AttendanceStatus.LATE] } } } },
        ],
      },
      select: {
        id: true,
        parentId: true,
        status: true,
        attendanceStatus: true,
        priceSnapshot: true,
        assignment: { select: { priceSnapshot: true } },
        attendance: { select: { status: true } },
        billingState: { select: { id: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    prisma.transaction.findMany({
      where: {
        appointmentId: { not: null },
        type: TransactionType.SESSION_CHARGE,
      },
      select: {
        id: true,
        appointmentId: true,
        parentId: true,
        type: true,
        direction: true,
        amount: true,
        reversesId: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);

  const plan = planBillingStateBackfill(
    appointments.map((a) => ({
      id: a.id,
      parentId: a.parentId,
      status: a.status,
      hasBillingState: a.billingState !== null,
      attendanceStatus: a.attendanceStatus,
      attendanceRowStatus: a.attendance?.status ?? null,
      priceSnapshot: a.priceSnapshot,
      assignmentPriceSnapshot: a.assignment?.priceSnapshot ?? null,
    })),
    chargeTxs,
  );

  let appliedCount = 0;
  if (apply && plan.creates.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const item of plan.creates) {
        const existing = await tx.appointmentBillingState.findUnique({
          where: { appointmentId: item.appointmentId },
          select: { id: true },
        });
        if (existing) continue;
        await tx.appointmentBillingState.create({
          data: {
            appointmentId: item.appointmentId,
            status: item.status,
            activeChargeTransactionId: item.activeChargeTransactionId,
            lastTransactionId: item.lastTransactionId,
            chargedAmount: item.chargedAmount,
          },
        });
        appliedCount += 1;
      }
    });
  }

  return {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    candidatesScanned: appointments.length,
    plannedCreates: plan.creates.length,
    created: apply ? appliedCount : 0,
    skippedExisting: plan.skippedExisting,
    skippedNoCharges: plan.skippedNoCharges,
    blockedCount: plan.blocked.length,
    blocked: plan.blocked,
    reviewRequiredCount: plan.reviewRequired.length,
    reviewRequired: plan.reviewRequired,
  };
}

async function main(): Promise<void> {
  const cli = assertSafeCliTarget(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    const summary = await backfillBillingState(prisma, cli.apply);
    process.stdout.write(
      `${JSON.stringify({ database: cli.databaseName, host: cli.host, ...summary }, null, 2)}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'backfill-billing-state failed'}\n`);
    process.exitCode = 1;
  });
}
