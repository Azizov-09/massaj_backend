import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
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
  Role,
  ServiceAssignmentStatus,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import {
  acquireCanonicalAdvisoryLocks,
  appointmentLockKey,
  assignmentLockKey,
  childLockKey,
  isPrismaUniqueViolation,
  runSerializableTx,
  specialistLockKey,
} from '../../common/idempotency/idempotency.util';
import {
  assertMaxDateRangeSpan,
  parseCalendarDate,
  parseLocalTime,
  parseQueryRangeBound,
} from '../../common/time/center-time.util';
import { RequestUser } from '../../common/types/request-user.type';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AppointmentSchedulingService } from './appointment-scheduling.service';
import { AppointmentQueryDto, CreateAppointmentDto } from './dto/appointments.dto';
import {
  APPOINTMENT_SELECT,
  AppointmentDto,
  presentAppointment,
} from './presenters/appointment.presenter';

const NON_FINANCIAL_ALLOWED_TRANSITIONS: Partial<Record<AppointmentStatus, AppointmentStatus[]>> = {
  SCHEDULED: [AppointmentStatus.CONFIRMED, AppointmentStatus.CANCELLED],
  CONFIRMED: [AppointmentStatus.CANCELLED],
  IN_PROGRESS: [AppointmentStatus.CANCELLED],
};

const ATTENDANCE_ONLY_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.COMPLETED,
  AppointmentStatus.NO_SHOW,
];

@Injectable()
export class AppointmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduling: AppointmentSchedulingService,
    private readonly idempotency: IdempotencyService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async create(dto: CreateAppointmentDto, user: RequestUser): Promise<AppointmentDto> {
    const parsedDate = parseCalendarDate(dto.date);
    const localTime = dto.startTime ? parseLocalTime(dto.startTime).formatted : null;
    const trimmedNotes = dto.notes?.trim() || undefined;

    const { specialistId: ownerSpecialistId } = await this.scheduling.authorizeOwnerSpecialist(user);
    let postCommitNotification: { userId: string; payload: unknown } | null = null;
    let conflictContext: {
      childId: string;
      specialistId: string;
      intervals: ReturnType<AppointmentSchedulingService['buildReservationRows']>['intervals'];
      rescheduledFromId?: string;
      assignmentId?: string;
    } = {
      childId: dto.childId,
      specialistId: ownerSpecialistId,
      intervals: [],
      rescheduledFromId: dto.rescheduledFrom,
      assignmentId: dto.assignmentId,
    };

    try {
      const { response } = await this.idempotency.execute<AppointmentDto>({
        scope: `user:${user.id}`,
        operationType: 'CREATE_APPOINTMENT',
        clientKey: dto.idempotencyKey,
        normalizedPayload: {
          childId: dto.childId,
          assignmentId: dto.assignmentId,
          date: parsedDate.isoDate,
          startTime: localTime,
          rescheduledFrom: dto.rescheduledFrom ?? null,
          notes: trimmedNotes ?? null,
        },
        authorize: async () => {
          await this.scheduling.authorizeOwnerSpecialist(user);
        },
        run: async (tx) => {
          const lockKeys = [assignmentLockKey(dto.assignmentId), childLockKey(dto.childId)];
          if (dto.rescheduledFrom) {
            lockKeys.push(appointmentLockKey(dto.rescheduledFrom));
          }
          await acquireCanonicalAdvisoryLocks(tx, lockKeys);

          const assignment = await tx.serviceAssignment.findUnique({
            where: { id: dto.assignmentId },
            select: {
              id: true,
              childId: true,
              parentId: true,
              serviceId: true,
              specialistId: true,
              serviceNameSnapshot: true,
              priceSnapshot: true,
              durationMinutesSnapshot: true,
              totalSessions: true,
              completedSessions: true,
              timezone: true,
              status: true,
              parent: { select: { userId: true } },
            },
          });

          if (!assignment) {
            throw new NotFoundException({
              code: DomainErrorCode.ASSIGNMENT_NOT_FOUND,
              message: 'Biriktirilgan xizmat topilmadi',
            });
          }
          if (assignment.childId !== dto.childId) {
            throw new ConflictException({
              code: DomainErrorCode.ASSIGNMENT_CHILD_MISMATCH,
              message: "Biriktirilgan xizmat ko'rsatilgan bolaga tegishli emas",
            });
          }
          if (assignment.status !== ServiceAssignmentStatus.ACTIVE) {
            throw new ConflictException({
              code: DomainErrorCode.ASSIGNMENT_NOT_ACTIVE,
              message: 'Faqat faol xizmat biriktirishida qabul yaratish mumkin',
            });
          }

          await this.scheduling.requireActiveChildAndService(tx, dto.childId, assignment.serviceId);
          const specialistId = assignment.specialistId ?? ownerSpecialistId;
          await this.scheduling.requireActiveSpecialist(tx, specialistId);

          // Acquire specialist lock in strict canonical order ('1_wallet' < '2_assignment' < '3_appointment' < '4_child' < '5_specialist')
          await acquireCanonicalAdvisoryLocks(tx, [specialistLockKey(specialistId)]);

          const excludedIds: string[] = [];

          if (dto.rescheduledFrom) {
            const source = await tx.appointment.findUnique({
              where: { id: dto.rescheduledFrom },
              select: {
                id: true,
                childId: true,
                assignmentId: true,
                status: true,
                attendanceStatus: true,
              },
            });
            if (!source) {
              throw new NotFoundException({
                code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
                message: "Ko'chirilayotgan asl qabul topilmadi",
              });
            }
            if (source.childId !== dto.childId || source.assignmentId !== assignment.id) {
              throw new ConflictException({
                code: DomainErrorCode.RESCHEDULE_MISMATCH,
                message: "Ko'chirilayotgan qabul ushbu bola va xizmat biriktirishiga mos emas",
              });
            }
            if (
              source.status === AppointmentStatus.COMPLETED ||
              source.attendanceStatus === AttendanceStatus.PRESENT ||
              source.attendanceStatus === AttendanceStatus.LATE
            ) {
              throw new ConflictException({
                code: DomainErrorCode.CANNOT_RESCHEDULE_COMPLETED,
                message: "Bajarilgan qabulni boshqa kunga ko'chirib bo'lmaydi",
              });
            }
            if (source.status === AppointmentStatus.CANCELLED) {
              throw new ConflictException({
                code: DomainErrorCode.CANNOT_RESCHEDULE_CANCELLED,
                message: "Bekor qilingan qabulni ko'chirib bo'lmaydi",
              });
            }
            if (source.status === AppointmentStatus.IN_PROGRESS) {
              throw new ConflictException({
                code: DomainErrorCode.CANNOT_RESCHEDULE_IN_PROGRESS,
                message: "Jarayondagi qabulni ko'chirib bo'lmaydi",
              });
            }

            const existingReplacement = await tx.appointment.findFirst({
              where: {
                rescheduledFromId: source.id,
                status: { not: AppointmentStatus.CANCELLED },
              },
              select: { id: true },
            });
            if (existingReplacement) {
              throw new ConflictException({
                code: DomainErrorCode.RESCHEDULE_ALREADY_EXISTS,
                message: "Ushbu qabul uchun faol ko'chirish allaqachon yaratilgan",
              });
            }

            // Active pre-session reschedules release the old slot atomically; NO_SHOW/ABSENT history stays immutable.
            if (
              source.status === AppointmentStatus.SCHEDULED ||
              source.status === AppointmentStatus.CONFIRMED
            ) {
              await tx.appointment.update({
                where: { id: source.id },
                data: {
                  status: AppointmentStatus.CANCELLED,
                  version: { increment: 1 },
                },
              });
              excludedIds.push(source.id);
            }
          }

          const remainingSessions = assignment.totalSessions - assignment.completedSessions;
          const activePendingCount = await tx.appointment.count({
            where: {
              assignmentId: assignment.id,
              status: {
                in: [
                  AppointmentStatus.SCHEDULED,
                  AppointmentStatus.CONFIRMED,
                  AppointmentStatus.IN_PROGRESS,
                ],
              },
            },
          });

          if (activePendingCount >= remainingSessions) {
            throw new ConflictException({
              code: DomainErrorCode.ASSIGNMENT_CAPACITY_EXCEEDED,
              message: "Ushbu xizmat biriktirishida bo'sh seans qolmagan",
            });
          }

          const timeZone = assignment.timezone || (await this.scheduling.resolveCenterTimeZone(tx));
          const { rows, intervals } = this.scheduling.buildReservationRows({
            assignmentId: assignment.id,
            childId: assignment.childId,
            parentId: assignment.parentId,
            specialistId,
            serviceId: assignment.serviceId,
            serviceNameSnapshot: assignment.serviceNameSnapshot,
            priceSnapshot: assignment.priceSnapshot,
            durationMinutesSnapshot: assignment.durationMinutesSnapshot,
            dates: [parsedDate.isoDate],
            localTime,
            timeZone,
            rescheduledFromId: dto.rescheduledFrom,
            notes: trimmedNotes,
          });

          conflictContext = {
            childId: assignment.childId,
            specialistId,
            intervals,
            rescheduledFromId: dto.rescheduledFrom,
            assignmentId: assignment.id,
          };

          await this.scheduling.assertTimedSlotsAvailable(tx, {
            specialistId,
            childId: assignment.childId,
            intervals,
            excludeAppointmentIds: excludedIds,
          });

          const rowInput = rows[0]!;
          const created = await tx.appointment.create({
            data: rowInput,
            select: APPOINTMENT_SELECT,
          });

          if (this.notifications) {
            const notif = await this.notifications.create(
              {
                userId: assignment.parent.userId,
                type: NotificationType.APPOINTMENT,
                title: 'Yangi qabul belgilandi',
                message: `${assignment.serviceNameSnapshot} qabuli ${parsedDate.isoDate}${localTime ? ` ${localTime}` : ''} sanasiga belgilandi.`,
                relatedEntity: 'Appointment',
                relatedEntityId: created.id,
                dedupeKey: `appointment-created:${created.id}`,
                allowSms: false,
              },
              tx,
            );
            if (notif) {
              postCommitNotification = { userId: assignment.parent.userId, payload: notif };
            }
          }

          await tx.activityLog.create({
            data: {
              userId: user.id,
              action: dto.rescheduledFrom ? 'APPOINTMENT_RESCHEDULED' : 'APPOINTMENT_CREATED',
              entity: 'Appointment',
              entityId: created.id,
              description: dto.rescheduledFrom
                ? `Rescheduled appointment from ${dto.rescheduledFrom} to ${parsedDate.isoDate}`
                : `Reserved appointment for assignment ${assignment.id} on ${parsedDate.isoDate}`,
              metadata: {
                assignmentId: assignment.id,
                rescheduledFromId: dto.rescheduledFrom ?? null,
                scheduledDate: parsedDate.isoDate,
                startTime: localTime,
              },
            },
          });

          const presented = presentAppointment(created, user.role);
          return {
            response: presented,
            resourceType: 'Appointment',
            resourceId: created.id,
          };
        },
      });

      if (postCommitNotification && this.notifications) {
        const toSend = postCommitNotification as { userId: string; payload: unknown };
        this.notifications.emitRealtimeNotification(toSend.userId, toSend.payload);
      }

      return response;
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        await this.scheduling.rethrowMappedUniqueConflict(error, conflictContext);
      }
      throw error;
    }
  }

  async list(query: AppointmentQueryDto, user: RequestUser) {
    const timeZone = await this.scheduling.resolveCenterTimeZone();
    const rangeFilter = this.buildScheduleRangeWhere(query.from, query.to, timeZone);

    const andFilters: Prisma.AppointmentWhereInput[] = [await this.accessWhere(user)];
    if (query.childId) andFilters.push({ childId: query.childId });
    if (query.assignmentId) andFilters.push({ assignmentId: query.assignmentId });
    if (query.specialistId) andFilters.push({ specialistId: query.specialistId });
    if (query.status) andFilters.push({ status: query.status });
    if (rangeFilter) andFilters.push(rangeFilter);

    const where: Prisma.AppointmentWhereInput = andFilters.length === 1 ? andFilters[0]! : { AND: andFilters };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.appointment.findMany({
        where,
        select: APPOINTMENT_SELECT,
        orderBy: [
          { scheduledDate: { sort: 'asc', nulls: 'last' } },
          { scheduledLocalTime: { sort: 'asc', nulls: 'last' } },
          { startAt: { sort: 'asc', nulls: 'last' } },
          { id: 'asc' },
        ],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.appointment.count({ where }),
    ]);

    return {
      items: items.map((item) => presentAppointment(item, user.role)),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async get(id: string, user: RequestUser): Promise<AppointmentDto> {
    const row = await this.prisma.appointment.findFirst({
      where: {
        AND: [{ id }, await this.accessWhere(user)],
      },
      select: APPOINTMENT_SELECT,
    });
    if (!row) {
      throw new NotFoundException({
        code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
        message: 'Qabul topilmadi',
      });
    }
    return presentAppointment(row, user.role);
  }

  retireLegacyUpdate(): never {
    throw new GoneException({
      code: DomainErrorCode.LEGACY_APPOINTMENT_PATCH_RETIRED,
      message:
        "Eski PATCH /appointments/:id bekor qilingan. Qabulni ko'chirish uchun rescheduledFrom bilan POST /appointments dan foydalaning",
    });
  }

  async updateStatus(id: string, status: AppointmentStatus, user: RequestUser): Promise<AppointmentDto> {
    return runSerializableTx(this.prisma, async (tx) => {
      // Acquire 3_appointment:<id> BEFORE reading so status changes serialize with AttendanceCommitService
      // (which locks 1_wallet -> 2_assignment -> 3_appointment); holding only this leaf lock cannot deadlock.
      await acquireCanonicalAdvisoryLocks(tx, [appointmentLockKey(id)]);

      const appointment = await tx.appointment.findUnique({
        where: { id },
        select: {
          id: true,
          specialistId: true,
          status: true,
          attendanceStatus: true,
          version: true,
          attendance: { select: { id: true } },
          billingState: { select: { status: true } },
        },
      });
      if (!appointment) {
        throw new NotFoundException({
          code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
          message: 'Qabul topilmadi',
        });
      }

      if (
        appointment.attendanceStatus === AttendanceStatus.PRESENT ||
        appointment.attendanceStatus === AttendanceStatus.ABSENT ||
        appointment.attendanceStatus === AttendanceStatus.LATE ||
        appointment.attendanceStatus === AttendanceStatus.NO_SHOW ||
        appointment.attendance !== null
      ) {
        throw new ConflictException({
          code: DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED,
          message: "Davomat belgilangan qabul holatini bekor qilib yoki o'zgartirib bo'lmaydi",
        });
      }

      if (
        status === AppointmentStatus.CANCELLED &&
        appointment.billingState?.status === AppointmentBillingStatus.CHARGED
      ) {
        throw new ConflictException({
          code: DomainErrorCode.BILLING_STATE_INCONSISTENT,
          message: "Faol to'lov yechimi (CHARGED) bo'lgan qabulni bekor qilib bo'lmaydi",
        });
      }

      if (user.role === Role.SPECIALIST) {
        const specialist = await tx.specialist.findUnique({
          where: { userId: user.id },
          select: { id: true },
        });
        if (!specialist || specialist.id !== appointment.specialistId) {
          throw new ForbiddenException({
            code: DomainErrorCode.FORBIDDEN,
            message: 'Qabul boshqa mutaxassisga tegishli',
          });
        }
      }

      if (ATTENDANCE_ONLY_STATUSES.includes(status)) {
        throw new BadRequestException({
          code: DomainErrorCode.VALIDATION_ERROR,
          message: 'COMPLETED yoki NO_SHOW holati faqat davomat tasdiqlash orqali belgilanadi',
        });
      }

      const allowedNext = NON_FINANCIAL_ALLOWED_TRANSITIONS[appointment.status] ?? [];
      if (!allowedNext.includes(status)) {
        throw new ConflictException({
          code: DomainErrorCode.CONFLICT,
          message: `Qabul holatini ${appointment.status} dan ${status} ga o'zgartirib bo'lmaydi`,
        });
      }

      const updateResult = await tx.appointment.updateMany({
        where: {
          id,
          version: appointment.version,
          status: appointment.status,
          attendanceStatus: null,
        },
        data: {
          status,
          version: { increment: 1 },
        },
      });
      if (updateResult.count !== 1) {
        const latest = await tx.appointment.findUnique({
          where: { id },
          select: { attendanceStatus: true, attendance: { select: { id: true } } },
        });
        if (latest && (latest.attendanceStatus !== null || latest.attendance !== null)) {
          throw new ConflictException({
            code: DomainErrorCode.ATTENDANCE_ALREADY_COMMITTED,
            message: "Davomat belgilangan qabul holatini bekor qilib yoki o'zgartirib bo'lmaydi",
          });
        }
        throw new ConflictException({
          code: DomainErrorCode.VERSION_CONFLICT,
          message: "Qabul boshqa so'rov tomonidan yangilangan. Sahifani yangilab qayta urinib ko'ring",
        });
      }

      const updated = await tx.appointment.findUnique({
        where: { id },
        select: APPOINTMENT_SELECT,
      });
      if (!updated) {
        throw new NotFoundException({
          code: DomainErrorCode.APPOINTMENT_NOT_FOUND,
          message: 'Qabul topilmadi',
        });
      }

      return presentAppointment(updated, user.role);
    });
  }

  private async accessWhere(user: RequestUser): Promise<Prisma.AppointmentWhereInput> {
    if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) return {};
    if (user.role === Role.SPECIALIST) return { specialist: { userId: user.id } };
    if (user.role === Role.PARENT) {
      return {
        OR: [
          { parent: { userId: user.id } },
          { child: { parents: { some: { parent: { userId: user.id } } } } },
        ],
      };
    }
    throw new ForbiddenException({
      code: DomainErrorCode.FORBIDDEN,
      message: "Kirish taqiqlangan",
    });
  }

  private buildScheduleRangeWhere(
    from: string | undefined,
    to: string | undefined,
    timeZone: string,
  ): Prisma.AppointmentWhereInput | undefined {
    if (!from && !to) return undefined;

    const fromBound = from ? parseQueryRangeBound(from, 'from', timeZone) : undefined;
    const toBound = to ? parseQueryRangeBound(to, 'to', timeZone) : undefined;

    if (fromBound && toBound && fromBound.utcInstant > toBound.utcInstant) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE_RANGE,
        message: "Boshlanish sanasi (from) tugash sanasidan (to) katta bo'lmasligi kerak",
      });
    }
    assertMaxDateRangeSpan(fromBound?.utcInstant, toBound?.utcInstant);

    const scheduledDateFilter: Prisma.DateTimeNullableFilter = {};
    const startAtFilter: Prisma.DateTimeNullableFilter = {};

    if (fromBound) {
      scheduledDateFilter.gte = parseCalendarDate(fromBound.calendarDate).utcMidnight;
      startAtFilter.gte = fromBound.utcInstant;
    }
    if (toBound) {
      scheduledDateFilter.lte = parseCalendarDate(toBound.calendarDate).utcMidnight;
      startAtFilter.lte = toBound.utcInstant;
    }

    return {
      OR: [
        { scheduledDate: scheduledDateFilter },
        { AND: [{ scheduledDate: null }, { startAt: startAtFilter }] },
      ],
    };
  }
}
