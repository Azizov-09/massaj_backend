import {
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AppointmentBillingStatus,
  AppointmentStatus,
  AttendanceStatus,
  NotificationType,
  Prisma,
  ServiceAssignmentStatus,
  TransactionDirection,
  TransactionType,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import {
  acquireCanonicalAdvisoryLocks,
  appointmentLockKey,
  assignmentLockKey,
  walletLockKey,
} from '../../common/idempotency/idempotency.util';
import { RequestUser } from '../../common/types/request-user.type';
import { PrismaService } from '../../database/prisma.service';
import { FinanceService } from '../finance/finance.service';
import { ParentAccountDto } from '../finance/presenters/finance.presenter';
import { NotificationsService } from '../notifications/notifications.service';
import {
  SERVICE_ASSIGNMENT_SELECT,
  ServiceAssignmentDto,
  presentServiceAssignment,
} from '../service-assignments/presenters/assignment.presenter';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { CommitAttendanceDto } from './dto/appointments.dto';
import {
  APPOINTMENT_SELECT,
  AppointmentDto,
  presentAppointment,
} from './presenters/appointment.presenter';

export interface AttendanceRecordDto {
  id: string;
  appointmentId: string;
  childId: string;
  specialistId: string | null;
  date: string;
  status: AttendanceStatus;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AttendanceCommitResultDto {
  appointment: AppointmentDto;
  attendance: AttendanceRecordDto;
  assignment: ServiceAssignmentDto;
  parentAccount: ParentAccountDto;
}

const PENDING_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.SCHEDULED,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
];

@Injectable()
export class AttendanceCommitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduling: AppointmentSchedulingService,
    private readonly finance: FinanceService,
    private readonly idempotency: IdempotencyService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async commit(
    appointmentId: string,
    dto: CommitAttendanceDto,
    user: RequestUser,
  ): Promise<AttendanceCommitResultDto> {
    const normalizedNote = dto.note?.trim() ? dto.note.trim() : null;
    await this.scheduling.authorizeOwnerSpecialist(user);

    let postCommitNotifications: Array<{ userId: string; payload: unknown }> = [];

    const { response, replayed } = await this.idempotency.execute<AttendanceCommitResultDto>({
      scope: `user:${user.id}`,
      operationType: 'COMMIT_ATTENDANCE',
      clientKey: dto.idempotencyKey,
      normalizedPayload: {
        appointmentId,
        status: dto.status,
        note: normalizedNote,
        expectedVersion: dto.expectedVersion,
      },
      authorize: async () => {
        await this.scheduling.authorizeOwnerSpecialist(user);
      },
      run: async (tx, idempotencyOperationId) => {
        // Re-check actor/specialist inside tx & read immutable link for canonical lock ordering:
        // 1_wallet -> 2_assignment -> 3_appointment
        await this.scheduling.authorizeOwnerSpecialist(user, tx);

        const link = await tx.appointment.findUnique({
          where: { id: appointmentId },
          select: { id: true, parentId: true, assignmentId: true },
        });
        if (!link) {
          throw new NotFoundException({
            code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
            message: 'Qabul topilmadi',
          });
        }
        if (!link.assignmentId) {
          throw new ConflictException({
            code: DomainErrorCode.ASSIGNMENT_REQUIRED,
            message: "Ushbu qabul xizmat biriktirishiga bog'lanmagan",
          });
        }

        await acquireCanonicalAdvisoryLocks(tx, [
          walletLockKey(link.parentId),
          assignmentLockKey(link.assignmentId),
          appointmentLockKey(link.id),
        ]);

        const [appointment, assignment] = await Promise.all([
          tx.appointment.findUnique({
            where: { id: link.id },
            select: {
              id: true,
              assignmentId: true,
              childId: true,
              parentId: true,
              specialistId: true,
              serviceId: true,
              serviceNameSnapshot: true,
              priceSnapshot: true,
              durationMinutesSnapshot: true,
              startAt: true,
              status: true,
              attendanceStatus: true,
              actualArrivalTime: true,
              version: true,
              parent: { select: { userId: true } },
              attendance: { select: { id: true, status: true, note: true } },
              billingState: {
                select: {
                  id: true,
                  status: true,
                  activeChargeTransactionId: true,
                  chargedAmount: true,
                  activeChargeTransaction: {
                    select: { id: true, amount: true },
                  },
                },
              },
            },
          }),
          tx.serviceAssignment.findUnique({
            where: { id: link.assignmentId },
            select: SERVICE_ASSIGNMENT_SELECT,
          }),
        ]);

        if (!appointment) {
          throw new NotFoundException({
            code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
            message: 'Qabul topilmadi',
          });
        }
        if (!assignment) {
          throw new NotFoundException({
            code: DomainErrorCode.ASSIGNMENT_NOT_FOUND,
            message: 'Xizmat biriktirishi topilmadi',
          });
        }
        if (appointment.status === AppointmentStatus.CANCELLED) {
          throw new ConflictException({
            code: DomainErrorCode.APPOINTMENT_CANCELLED,
            message: 'Bekor qilingan qabulga davomat belgilab bo‘lmaydi',
          });
        }
        if (appointment.version !== dto.expectedVersion) {
          throw new ConflictException({
            code: DomainErrorCode.VERSION_CONFLICT,
            message: "Qabul boshqa so'rov tomonidan yangilangan. Sahifani yangilab qayta urinib ko'ring",
          });
        }
        if (assignment.status === ServiceAssignmentStatus.ARCHIVED) {
          throw new ConflictException({
            code: DomainErrorCode.ASSIGNMENT_ARCHIVED,
            message: 'Arxivlangan xizmat biriktirishida davomat belgilab bo‘lmaydi',
          });
        }

        // Verify full relation integrity inside tx
        const childParent = await tx.childParent.findUnique({
          where: {
            childId_parentId: { childId: appointment.childId, parentId: appointment.parentId },
          },
          select: { id: true, parent: { select: { user: { select: { status: true } } } } },
        });
        if (!childParent || appointment.childId !== assignment.childId) {
          throw new ConflictException({
            code: DomainErrorCode.CONFLICT,
            message: "Bola, ota-ona va xizmat biriktirishi bog'lanishi mos emas",
          });
        }
        await this.scheduling.requireActiveChildAndService(
          tx,
          appointment.childId,
          appointment.serviceId,
        );
        await this.scheduling.requireActiveSpecialist(tx, appointment.specialistId);

        const unitPrice = appointment.priceSnapshot ?? assignment.priceSnapshot;
        if (unitPrice === null || unitPrice === undefined) {
          throw new ConflictException({
            code: DomainErrorCode.PRICE_SNAPSHOT_MISSING,
            message: "Xizmat narxi snapshot'i topilmadi",
          });
        }

        const prevOutcome = this.normalizeOutcome(
          appointment.attendanceStatus ?? appointment.attendance?.status ?? null,
        );
        const nextOutcome: 'PRESENT' | 'ABSENT' = dto.status;
        const isNoteOnly = prevOutcome === nextOutcome;
        const now = new Date();

        let completedDelta = 0;
        let nextAppointmentStatus: AppointmentStatus = appointment.status;
        let nextActualArrivalTime: Date | null = appointment.actualArrivalTime;
        let walletDelta = 0n;
        let chargeTxId: string | null = null;
        let reversalTxId: string | null = null;
        let billingAction: 'NONE' | 'CHARGE' | 'FREE' | 'REVERSE' | 'UNBILLED' = 'NONE';
        let activeChargeAmount = 0;

        // Track earliest arrival time in audit log metadata across PRESENT -> ABSENT -> PRESENT cycles
        let firstArrivalIso = appointment.actualArrivalTime?.toISOString() ?? null;
        if (!firstArrivalIso && prevOutcome === 'ABSENT' && nextOutcome === 'PRESENT') {
          const priorAudit = await tx.activityLog.findFirst({
            where: { entity: 'Appointment', entityId: appointment.id, action: 'ATTENDANCE_COMMITTED' },
            orderBy: { createdAt: 'asc' },
            select: { metadata: true },
          });
          const meta = priorAudit?.metadata as { firstActualArrivalTime?: unknown } | null;
          if (meta && typeof meta.firstActualArrivalTime === 'string') {
            firstArrivalIso = meta.firstActualArrivalTime;
          }
        }

        if (isNoteOnly) {
          // PRESENT->PRESENT or ABSENT->ABSENT note-only update: zero counter, zero money, preserve arrival time
          nextAppointmentStatus =
            nextOutcome === 'PRESENT' ? AppointmentStatus.COMPLETED : AppointmentStatus.NO_SHOW;
        } else if (nextOutcome === 'PRESENT') {
          // UNMARKED -> PRESENT or ABSENT -> PRESENT
          if (prevOutcome === null) {
            const legacyUnreversedCharge = await tx.transaction.findFirst({
              where: {
                appointmentId: appointment.id,
                type: TransactionType.SESSION_CHARGE,
                direction: TransactionDirection.OUT,
                reversesId: null,
                reversedBy: { none: {} },
              },
              select: { id: true },
            });
            if (legacyUnreversedCharge) {
              throw new ConflictException({
                code: DomainErrorCode.LEGACY_CHARGE_EXISTS,
                message:
                  "Ushbu qabul uchun avvalgi yopilmagan to'lov yechimi (legacy charge) mavjud; ikki marta yechim oldini olindi",
              });
            }
          }
          if (prevOutcome === 'ABSENT') {
            const activeReplacements = await tx.appointment.count({
              where: {
                rescheduledFromId: appointment.id,
                status: { not: AppointmentStatus.CANCELLED },
              },
            });
            if (activeReplacements > 0) {
              throw new ConflictException({
                code: DomainErrorCode.ABSENT_ALREADY_RESCHEDULED,
                message: "Ushbu kelmagan qabul allaqachon boshqa kunga ko'chirilgan",
              });
            }
          }

          if (assignment.completedSessions + 1 > assignment.totalSessions) {
            throw new ConflictException({
              code: DomainErrorCode.ASSIGNMENT_COMPLETED_EXCEEDED,
              message: 'Bajarilgan seanslar soni umumiy seanslar sonidan oshib ketdi',
            });
          }

          if (prevOutcome === 'ABSENT') {
            const otherPending = await tx.appointment.count({
              where: {
                assignmentId: assignment.id,
                id: { not: appointment.id },
                status: { in: PENDING_STATUSES },
              },
            });
            if (assignment.completedSessions + 1 + otherPending > assignment.totalSessions) {
              throw new ConflictException({
                code: DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED,
                message: "Xizmat biriktirishida bo'sh seans limiti tugagan",
              });
            }
          }

          completedDelta = 1;
          nextAppointmentStatus = AppointmentStatus.COMPLETED;
          nextActualArrivalTime =
            appointment.actualArrivalTime ??
            (firstArrivalIso ? new Date(firstArrivalIso) : now);
          if (!firstArrivalIso) {
            firstArrivalIso = nextActualArrivalTime.toISOString();
          }

          if (unitPrice > 0) {
            billingAction = 'CHARGE';
            activeChargeAmount = unitPrice;
            walletDelta = -BigInt(unitPrice);
          } else {
            billingAction = 'FREE';
            activeChargeAmount = 0;
          }
        } else {
          // UNMARKED -> ABSENT or PRESENT -> ABSENT
          nextAppointmentStatus = AppointmentStatus.NO_SHOW;
          nextActualArrivalTime = null;

          if (prevOutcome === 'PRESENT') {
            if (assignment.completedSessions < 1) {
              throw new ConflictException({
                code: DomainErrorCode.CONFLICT,
                message: 'Bajarilgan seanslar hisoblagichi manfiy bo‘lishi mumkin emas',
              });
            }
            completedDelta = -1;

            if (
              appointment.billingState?.status === AppointmentBillingStatus.CHARGED &&
              appointment.billingState.activeChargeTransaction
            ) {
              billingAction = 'REVERSE';
              activeChargeAmount = appointment.billingState.activeChargeTransaction.amount;
              walletDelta = BigInt(activeChargeAmount);
            } else if (appointment.billingState?.status === AppointmentBillingStatus.FREE) {
              billingAction = 'UNBILLED';
            }
          }
        }

        // 1. Update Assignment counter & status if changed
        const nextCompleted = assignment.completedSessions + completedDelta;
        const nextAssignmentStatus =
          nextCompleted >= assignment.totalSessions
            ? ServiceAssignmentStatus.COMPLETED
            : ServiceAssignmentStatus.ACTIVE;

        const updatedAssignment =
          completedDelta !== 0 || assignment.status !== nextAssignmentStatus
            ? await tx.serviceAssignment.update({
                where: { id: assignment.id },
                data: {
                  completedSessions: nextCompleted,
                  status: nextAssignmentStatus,
                  version: { increment: 1 },
                },
                select: SERVICE_ASSIGNMENT_SELECT,
              })
            : assignment;

        // 2. Update Appointment status, attendanceStatus, arrival time, version
        const updatedAppointment = await tx.appointment.update({
          where: { id: appointment.id },
          data: {
            status: nextAppointmentStatus,
            attendanceStatus: nextOutcome,
            actualArrivalTime: nextActualArrivalTime,
            version: { increment: 1 },
          },
          select: APPOINTMENT_SELECT,
        });

        // 3. Single current Attendance row per appointmentId
        const attendanceDate = appointment.startAt ?? now;
        const upsertedAttendance = await tx.attendance.upsert({
          where: { appointmentId: appointment.id },
          create: {
            appointmentId: appointment.id,
            childId: appointment.childId,
            specialistId: appointment.specialistId,
            status: nextOutcome,
            note: normalizedNote,
            date: attendanceDate,
          },
          update: {
            status: nextOutcome,
            note: normalizedNote,
          },
          select: {
            id: true,
            appointmentId: true,
            childId: true,
            specialistId: true,
            date: true,
            status: true,
            note: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        // 4. Ledger + ParentWallet + AppointmentBillingState
        let parentAccount: ParentAccountDto;
        if (billingAction === 'CHARGE') {
          const chargeTx = await tx.transaction.create({
            data: {
              parentId: appointment.parentId,
              childId: appointment.childId,
              appointmentId: appointment.id,
              assignmentId: assignment.id,
              type: TransactionType.SESSION_CHARGE,
              direction: TransactionDirection.OUT,
              amount: activeChargeAmount,
              description: `${appointment.serviceNameSnapshot ?? assignment.serviceNameSnapshot} seansi uchun yechim`,
              idempotencyKey: `charge:${appointment.id}:v${updatedAppointment.version}`,
              idempotencyOperationId,
              occurredAt: now,
              actorUserId: user.id,
            },
            select: { id: true },
          });
          chargeTxId = chargeTx.id;

          parentAccount = await this.finance.applyWalletDeltaTx(
            tx,
            appointment.parentId,
            walletDelta,
            chargeTx.id,
          );

          await tx.appointmentBillingState.upsert({
            where: { appointmentId: appointment.id },
            create: {
              appointmentId: appointment.id,
              status: AppointmentBillingStatus.CHARGED,
              activeChargeTransactionId: chargeTx.id,
              lastTransactionId: chargeTx.id,
              chargedAmount: activeChargeAmount,
              version: 0,
            },
            update: {
              status: AppointmentBillingStatus.CHARGED,
              activeChargeTransactionId: chargeTx.id,
              lastTransactionId: chargeTx.id,
              chargedAmount: activeChargeAmount,
              version: { increment: 1 },
            },
          });
        } else if (billingAction === 'FREE') {
          parentAccount = await this.ensureOrReadWalletTx(tx, appointment.parentId);
          await tx.appointmentBillingState.upsert({
            where: { appointmentId: appointment.id },
            create: {
              appointmentId: appointment.id,
              status: AppointmentBillingStatus.FREE,
              activeChargeTransactionId: null,
              lastTransactionId: null,
              chargedAmount: 0,
              version: 0,
            },
            update: {
              status: AppointmentBillingStatus.FREE,
              activeChargeTransactionId: null,
              lastTransactionId: null,
              chargedAmount: 0,
              version: { increment: 1 },
            },
          });
        } else if (billingAction === 'REVERSE' && appointment.billingState?.activeChargeTransaction) {
          const origTx = appointment.billingState.activeChargeTransaction;
          const reversalTx = await tx.transaction.create({
            data: {
              parentId: appointment.parentId,
              childId: appointment.childId,
              appointmentId: appointment.id,
              assignmentId: assignment.id,
              reversesId: origTx.id,
              type: TransactionType.SESSION_CHARGE,
              direction: TransactionDirection.IN,
              amount: origTx.amount,
              description: `Davomat bekor qilinishi sababli seans sarfini qaytarish`,
              idempotencyKey: `reversal:${origTx.id}`,
              idempotencyOperationId,
              occurredAt: now,
              actorUserId: user.id,
            },
            select: { id: true },
          });
          reversalTxId = reversalTx.id;

          parentAccount = await this.finance.applyWalletDeltaTx(
            tx,
            appointment.parentId,
            walletDelta,
            reversalTx.id,
          );

          await tx.appointmentBillingState.update({
            where: { id: appointment.billingState.id },
            data: {
              status: AppointmentBillingStatus.REVERSED,
              activeChargeTransactionId: null,
              lastTransactionId: reversalTx.id,
              chargedAmount: null,
              version: { increment: 1 },
            },
          });
        } else if (billingAction === 'UNBILLED' && appointment.billingState) {
          parentAccount = await this.ensureOrReadWalletTx(tx, appointment.parentId);
          await tx.appointmentBillingState.update({
            where: { id: appointment.billingState.id },
            data: {
              status: AppointmentBillingStatus.UNBILLED,
              activeChargeTransactionId: null,
              chargedAmount: null,
              version: { increment: 1 },
            },
          });
        } else {
          parentAccount = await this.ensureOrReadWalletTx(tx, appointment.parentId);
        }

        // 5. Reserved sessions count for assignment DTO
        const reservedSessions = await tx.appointment.count({
          where: {
            assignmentId: assignment.id,
            status: { in: PENDING_STATUSES },
          },
        });

        // 6. Audit Log & In-App Notifications inside tx (no external SMS/socket calls inside tx)
        await tx.activityLog.create({
          data: {
            userId: user.id,
            action: isNoteOnly ? 'ATTENDANCE_NOTE_UPDATED' : 'ATTENDANCE_COMMITTED',
            entity: 'Appointment',
            entityId: appointment.id,
            description: `${prevOutcome ?? 'UNMARKED'} -> ${nextOutcome} on appointment ${appointment.id}`,
            metadata: {
              oldStatus: prevOutcome ?? 'UNMARKED',
              newStatus: nextOutcome,
              actorUserId: user.id,
              completedDelta,
              billingAction,
              chargeTransactionId: chargeTxId,
              reversalTransactionId: reversalTxId,
              previousActualArrivalTime: appointment.actualArrivalTime?.toISOString() ?? null,
              firstActualArrivalTime: firstArrivalIso,
              newBalance: parentAccount.balance,
              newDebt: parentAccount.debt,
            },
          },
        });

        const txNotifications: Array<{ userId: string; payload: unknown }> = [];
        if (this.notifications && !isNoteOnly) {
          const statusTitle = nextOutcome === 'PRESENT' ? 'Qabul bajarildi' : 'Qabulga kelmadi';
          const statusMessage =
            nextOutcome === 'PRESENT'
              ? `${updatedAppointment.serviceNameSnapshot ?? assignment.serviceNameSnapshot} seansi o'tkazildi deb belgilandi.`
              : `${updatedAppointment.serviceNameSnapshot ?? assignment.serviceNameSnapshot} seansiga kelmadi deb belgilandi.`;
          const sessionNotif = await this.notifications.create(
            {
              userId: appointment.parent.userId,
              type: NotificationType.SESSION,
              title: statusTitle,
              message: statusMessage,
              relatedEntity: 'Appointment',
              relatedEntityId: appointment.id,
              dedupeKey: `attendance-commit:${appointment.id}:v${updatedAppointment.version}`,
              allowSms: false,
            },
            tx,
          );
          if (sessionNotif) {
            txNotifications.push({ userId: appointment.parent.userId, payload: sessionNotif });
          }

          if (billingAction === 'CHARGE' && parentAccount.debt > 0) {
            const debtNotif = await this.notifications.create(
              {
                userId: appointment.parent.userId,
                type: NotificationType.DEBT,
                title: 'Qarzdorlik haqida ogohlantirish',
                message: `Muolaja uchun ${activeChargeAmount.toLocaleString()} UZS yechildi. Joriy qarzdorlik: ${parentAccount.debt.toLocaleString()} UZS.`,
                relatedEntity: 'Transaction',
                relatedEntityId: chargeTxId ?? undefined,
                dedupeKey: `attendance-debt:${appointment.id}:v${updatedAppointment.version}`,
                allowSms: false,
              },
              tx,
            );
            if (debtNotif) {
              txNotifications.push({ userId: appointment.parent.userId, payload: debtNotif });
            }
          }
        }
        postCommitNotifications = txNotifications;

        const presentedResponse: AttendanceCommitResultDto = {
          appointment: presentAppointment(updatedAppointment, user.role),
          attendance: {
            id: upsertedAttendance.id,
            appointmentId: upsertedAttendance.appointmentId ?? appointment.id,
            childId: upsertedAttendance.childId,
            specialistId: upsertedAttendance.specialistId,
            date: upsertedAttendance.date.toISOString(),
            status: upsertedAttendance.status,
            note: upsertedAttendance.note,
            createdAt: upsertedAttendance.createdAt.toISOString(),
            updatedAt: upsertedAttendance.updatedAt.toISOString(),
          },
          assignment: presentServiceAssignment(updatedAssignment, user.role, reservedSessions),
          parentAccount,
        };

        return {
          response: presentedResponse,
          resourceType: 'Appointment',
          resourceId: appointment.id,
        };
      },
    });

    if (!replayed && this.notifications) {
      for (const item of postCommitNotifications) {
        this.notifications.emitRealtimeNotification(item.userId, item.payload);
      }
    }

    return response;
  }

  private normalizeOutcome(status: AttendanceStatus | null): 'PRESENT' | 'ABSENT' | null {
    if (status === AttendanceStatus.PRESENT || status === AttendanceStatus.LATE) return 'PRESENT';
    if (status === AttendanceStatus.ABSENT || status === AttendanceStatus.NO_SHOW) return 'ABSENT';
    return null;
  }

  private async ensureOrReadWalletTx(
    tx: Prisma.TransactionClient,
    parentId: string,
  ): Promise<ParentAccountDto> {
    const existing = await tx.parentWallet.findUnique({
      where: { parentId },
      select: { netUZS: true },
    });
    if (existing) {
      return this.finance.readParentAccount(parentId, tx);
    }
    const computed = await this.finance.readParentAccount(parentId, tx);
    await tx.parentWallet.upsert({
      where: { parentId },
      create: {
        parentId,
        netUZS: BigInt(computed.net),
        version: 0,
      },
      update: {},
    });
    return computed;
  }
}
