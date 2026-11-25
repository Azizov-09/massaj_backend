import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AppointmentStatus,
  ChildStatus,
  Prisma,
  Role,
  ServiceStatus,
  SpecialistStatus,
  UserStatus,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import {
  DEFAULT_CENTER_TIMEZONE,
  assertValidTimeZone,
  localDateAndTimeToUtc,
  parseCalendarDate,
} from '../../common/time/center-time.util';
import { RequestUser } from '../../common/types/request-user.type';
import { PrismaService } from '../../database/prisma.service';

export interface TimeInterval {
  dateIso: string;
  localTime: string;
  startAt: Date;
  endAt: Date;
}

export interface BuildReservationInput {
  assignmentId: string;
  childId: string;
  parentId: string;
  specialistId: string;
  serviceId: string;
  serviceNameSnapshot: string;
  priceSnapshot: number;
  durationMinutesSnapshot: number;
  dates: readonly string[];
  localTime: string | null;
  timeZone: string;
  rescheduledFromId?: string;
  notes?: string;
}

@Injectable()
export class AppointmentSchedulingService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveCenterTimeZone(tx: Prisma.TransactionClient = this.prisma): Promise<string> {
    const settings = await tx.centerSettings.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { timezone: true },
    });
    return assertValidTimeZone(settings?.timezone ?? DEFAULT_CENTER_TIMEZONE);
  }

  /**
   * Re-verifies caller status, role, and active linked Specialist profile against live DB state.
   * Called on every attempt (including idempotency replays) so deactivated or unlinked users fail closed.
   */
  async authorizeOwnerSpecialist(
    user: RequestUser,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<{ specialistId: string }> {
    if (user.role !== Role.SUPER_ADMIN && user.role !== Role.ADMIN) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: 'Ushbu amal faqat markaz egasi (ADMIN / SUPER_ADMIN) uchun ruxsat etilgan',
      });
    }

    const dbUser = await tx.user.findUnique({
      where: { id: user.id },
      select: {
        status: true,
        role: true,
        specialist: { select: { id: true, status: true } },
      },
    });

    if (!dbUser || dbUser.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException({
        code: DomainErrorCode.UNAUTHORIZED,
        message: 'Foydalanuvchi hisobi faol emas',
      });
    }

    if (dbUser.role !== Role.SUPER_ADMIN && dbUser.role !== Role.ADMIN) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: 'Ushbu amal faqat markaz egasi uchun ruxsat etilgan',
      });
    }

    if (!dbUser.specialist || dbUser.specialist.status !== SpecialistStatus.ACTIVE) {
      throw new ForbiddenException({
        code: DomainErrorCode.OWNER_SPECIALIST_LINK_REQUIRED,
        message: "Markaz egasi faol mutaxassis profiliga bog'lanmagan",
      });
    }

    return { specialistId: dbUser.specialist.id };
  }

  async resolveBillingParent(
    tx: Prisma.TransactionClient,
    childId: string,
  ): Promise<{ parentId: string; parentUserId: string }> {
    const links = await tx.childParent.findMany({
      where: { childId },
      select: {
        parentId: true,
        isPrimary: true,
        parent: {
          select: {
            id: true,
            userId: true,
            user: { select: { status: true } },
          },
        },
      },
    });

    if (links.length === 0) {
      throw new ConflictException({
        code: DomainErrorCode.BILLING_PARENT_MISSING,
        message: "Bolaga to'lovchi vasiy (ota-ona) biriktirilmagan",
      });
    }

    let chosen = links[0]!;
    if (links.length > 1) {
      const primaries = links.filter((link) => link.isPrimary);
      if (primaries.length !== 1) {
        throw new ConflictException({
          code: DomainErrorCode.BILLING_PARENT_AMBIGUOUS,
          message: "Bolada bir nechta vasiy bor, lekin bitta asosiy (primary) to'lovchi belgilanmagan",
        });
      }
      chosen = primaries[0]!;
    }

    if (chosen.parent.user.status !== UserStatus.ACTIVE) {
      throw new ConflictException({
        code: DomainErrorCode.BILLING_PARENT_INACTIVE,
        message: "Asosiy vasiy hisobi faol emas",
      });
    }

    return {
      parentId: chosen.parent.id,
      parentUserId: chosen.parent.userId,
    };
  }

  async requireActiveChildAndService(
    tx: Prisma.TransactionClient,
    childId: string,
    serviceId: string,
  ) {
    const [child, service] = await Promise.all([
      tx.child.findUnique({ where: { id: childId }, select: { id: true, status: true } }),
      tx.service.findUnique({
        where: { id: serviceId },
        select: { id: true, name: true, price: true, durationMinutes: true, status: true },
      }),
    ]);

    if (!child) {
      throw new NotFoundException({
        code: DomainErrorCode.CHILD_NOT_FOUND,
        message: 'Bola topilmadi',
      });
    }
    if (child.status !== ChildStatus.ACTIVE) {
      throw new ConflictException({
        code: DomainErrorCode.CHILD_NOT_ACTIVE,
        message: 'Faqat faol bola uchun amal bajarilishi mumkin',
      });
    }
    if (!service) {
      throw new NotFoundException({
        code: DomainErrorCode.SERVICE_NOT_FOUND,
        message: 'Xizmat topilmadi',
      });
    }
    if (service.status !== ServiceStatus.ACTIVE) {
      throw new ConflictException({
        code: DomainErrorCode.SERVICE_NOT_ACTIVE,
        message: 'Faqat faol xizmat tanlanishi mumkin',
      });
    }
    if (!Number.isInteger(service.durationMinutes) || service.durationMinutes <= 0) {
      throw new BadRequestException({
        code: DomainErrorCode.VALIDATION_ERROR,
        message: "Xizmat davomiyligi noto'g'ri sozlangan",
      });
    }
    return { child, service };
  }

  async requireActiveSpecialist(tx: Prisma.TransactionClient, specialistId: string): Promise<void> {
    const specialist = await tx.specialist.findUnique({
      where: { id: specialistId },
      select: { id: true, status: true, user: { select: { status: true } } },
    });
    if (
      !specialist ||
      specialist.status !== SpecialistStatus.ACTIVE ||
      specialist.user.status !== UserStatus.ACTIVE
    ) {
      throw new ConflictException({
        code: DomainErrorCode.SPECIALIST_NOT_ACTIVE,
        message: 'Biriktirilgan mutaxassis hisobi faol emas',
      });
    }
  }

  buildReservationRows(input: BuildReservationInput): {
    rows: Prisma.AppointmentCreateManyInput[];
    intervals: TimeInterval[];
  } {
    const intervals: TimeInterval[] = [];
    const durationMs = input.durationMinutesSnapshot * 60_000;

    const rows: Prisma.AppointmentCreateManyInput[] = input.dates.map((dateIso) => {
      const parsedDate = parseCalendarDate(dateIso);
      let startAt: Date | null = null;
      let endAt: Date | null = null;

      if (input.localTime !== null) {
        startAt = localDateAndTimeToUtc(parsedDate.isoDate, input.localTime, input.timeZone);
        endAt = new Date(startAt.getTime() + durationMs);
        intervals.push({
          dateIso: parsedDate.isoDate,
          localTime: input.localTime,
          startAt,
          endAt,
        });
      }

      return {
        assignmentId: input.assignmentId,
        childId: input.childId,
        parentId: input.parentId,
        specialistId: input.specialistId,
        serviceId: input.serviceId,
        serviceNameSnapshot: input.serviceNameSnapshot,
        priceSnapshot: input.priceSnapshot,
        durationMinutesSnapshot: input.durationMinutesSnapshot,
        scheduledDate: parsedDate.utcMidnight,
        scheduledLocalTime: input.localTime,
        startAt,
        endAt,
        timezone: input.timeZone,
        status: AppointmentStatus.SCHEDULED,
        version: 0,
        rescheduledFromId: input.rescheduledFromId ?? null,
        notes: input.notes ?? null,
      };
    });

    return { rows, intervals };
  }

  async assertTimedSlotsAvailable(
    tx: Prisma.TransactionClient,
    params: {
      specialistId: string;
      childId: string;
      intervals: readonly TimeInterval[];
      excludeAppointmentIds?: readonly string[];
    },
  ): Promise<void> {
    if (params.intervals.length === 0) return;

    // Self-overlap check (defensive guard against large durations)
    const sorted = [...params.intervals].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i]!.startAt < sorted[i - 1]!.endAt) {
        throw new ConflictException({
          code: DomainErrorCode.SCHEDULE_CONFLICT,
          message: 'Yaratilayotgan qabul vaqtlari bir-biri bilan kesishmoqda',
        });
      }
    }

    const intervalClauses: Prisma.AppointmentWhereInput[] = sorted.map((slot) => ({
      AND: [{ startAt: { lt: slot.endAt } }, { endAt: { gt: slot.startAt } }],
    }));

    const conflict = await tx.appointment.findFirst({
      where: {
        id: params.excludeAppointmentIds?.length
          ? { notIn: [...params.excludeAppointmentIds] }
          : undefined,
        status: { not: AppointmentStatus.CANCELLED },
        startAt: { not: null },
        endAt: { not: null },
        OR: [{ specialistId: params.specialistId }, { childId: params.childId }],
        AND: [{ OR: intervalClauses }],
      },
      select: { id: true, specialistId: true, childId: true },
    });

    if (conflict) {
      if (conflict.specialistId === params.specialistId) {
        throw new ConflictException({
          code: DomainErrorCode.SPECIALIST_TIME_CONFLICT,
          message: 'Tanlangan vaqtda mutaxassis band',
        });
      }
      throw new ConflictException({
        code: DomainErrorCode.CHILD_TIME_CONFLICT,
        message: 'Tanlangan vaqtda bola uchun boshqa qabul mavjud',
      });
    }
  }

  /**
   * Maps P2002 unique violations using live domain verification queries first,
   * never trusting error.meta.target alone.
   */
  async rethrowMappedUniqueConflict(
    error: unknown,
    context: {
      childId: string;
      specialistId: string;
      intervals: readonly TimeInterval[];
      rescheduledFromId?: string;
      assignmentId?: string;
    },
  ): Promise<never> {
    if (context.rescheduledFromId) {
      const existingReplacement = await this.prisma.appointment.findFirst({
        where: {
          rescheduledFromId: context.rescheduledFromId,
          status: { not: AppointmentStatus.CANCELLED },
        },
        select: { id: true },
      });
      if (existingReplacement) {
        throw new ConflictException({
          code: DomainErrorCode.RESCHEDULE_ALREADY_EXISTS,
          message: "Bu qabul uchun faol ko'chirish allaqachon mavjud",
        });
      }
    }

    if (context.intervals.length > 0) {
      await this.assertTimedSlotsAvailable(this.prisma, {
        specialistId: context.specialistId,
        childId: context.childId,
        intervals: context.intervals,
      });
    }

    if (context.assignmentId) {
      const assignment = await this.prisma.serviceAssignment.findUnique({
        where: { id: context.assignmentId },
        select: { totalSessions: true, completedSessions: true },
      });
      if (assignment) {
        const pending = await this.prisma.appointment.count({
          where: {
            assignmentId: context.assignmentId,
            status: {
              in: [AppointmentStatus.SCHEDULED, AppointmentStatus.CONFIRMED, AppointmentStatus.IN_PROGRESS],
            },
          },
        });
        const remaining = assignment.totalSessions - assignment.completedSessions;
        if (pending >= remaining) {
          throw new ConflictException({
            code: DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED,
            message: 'Biriktirilgan xizmatda boshqa faol qabul uchun seans qolmagan',
          });
        }
      }
    }

    throw new ConflictException({
      code: DomainErrorCode.SCHEDULE_CONFLICT,
      message: "Parallel so'rov tufayli jadval ziddiyati yuz berdi",
    });
  }
}
