import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppointmentStatus, Role, ServiceAssignmentStatus } from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import {
  acquireCanonicalAdvisoryLocks,
  assignmentLockKey,
  childLockKey,
  isPrismaUniqueViolation,
  specialistLockKey,
} from '../../common/idempotency/idempotency.util';
import { AccessService } from '../../common/services/access.service';
import {
  addCalendarDays,
  formatCalendarDate,
  generateReservationDates,
  normalizeWorkingDays,
  parseCalendarDate,
  parseLocalTime,
} from '../../common/time/center-time.util';
import { RequestUser } from '../../common/types/request-user.type';
import { AppConfiguration } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { AppointmentSchedulingService } from '../appointments/appointment-scheduling.service';
import { CreateServiceAssignmentDto, ExtendServiceAssignmentDto } from './dto/service-assignments.dto';
import {
  SERVICE_ASSIGNMENT_SELECT,
  ServiceAssignmentDto,
  presentServiceAssignment,
} from './presenters/assignment.presenter';

const PENDING_RESERVATION_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.SCHEDULED,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.IN_PROGRESS,
];

@Injectable()
export class ServiceAssignmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduling: AppointmentSchedulingService,
    private readonly idempotency: IdempotencyService,
    private readonly access: AccessService,
    @Optional() private readonly config?: ConfigService<AppConfiguration>,
  ) {}

  private maxAssignmentSessions(): number {
    const configured = this.config?.get('assignment.maxSessions', { infer: true });
    return typeof configured === 'number' && Number.isInteger(configured) && configured >= 1
      ? configured
      : 100;
  }

  async create(dto: CreateServiceAssignmentDto, user: RequestUser): Promise<ServiceAssignmentDto> {
    const maxSessions = this.maxAssignmentSessions();
    const parsedStartDate = parseCalendarDate(dto.startDate);
    const normalizedWorkingDays = normalizeWorkingDays(dto.workingDays);
    const localTime = dto.startTime ? parseLocalTime(dto.startTime).formatted : null;
    const dates = generateReservationDates(
      parsedStartDate.isoDate,
      normalizedWorkingDays,
      dto.totalSessions,
      maxSessions,
    );

    const { specialistId } = await this.scheduling.authorizeOwnerSpecialist(user);
    let conflictContext: {
      childId: string;
      specialistId: string;
      intervals: ReturnType<AppointmentSchedulingService['buildReservationRows']>['intervals'];
    } = { childId: dto.childId, specialistId, intervals: [] };

    try {
      const { response } = await this.idempotency.execute<ServiceAssignmentDto>({
        scope: `user:${user.id}`,
        operationType: 'CREATE_SERVICE_ASSIGNMENT',
        clientKey: dto.idempotencyKey,
        normalizedPayload: {
          childId: dto.childId,
          serviceId: dto.serviceId,
          totalSessions: dto.totalSessions,
          startDate: parsedStartDate.isoDate,
          workingDays: normalizedWorkingDays,
          startTime: localTime,
        },
        authorize: async () => {
          await this.scheduling.authorizeOwnerSpecialist(user);
        },
        run: async (tx) => {
          await acquireCanonicalAdvisoryLocks(tx, [
            childLockKey(dto.childId),
            specialistLockKey(specialistId),
          ]);

          const [{ service }, billingParent, timeZone] = await Promise.all([
            this.scheduling.requireActiveChildAndService(tx, dto.childId, dto.serviceId),
            this.scheduling.resolveBillingParent(tx, dto.childId),
            this.scheduling.resolveCenterTimeZone(tx),
          ]);

          const assignment = await tx.serviceAssignment.create({
            data: {
              childId: dto.childId,
              parentId: billingParent.parentId,
              serviceId: service.id,
              specialistId,
              serviceNameSnapshot: service.name,
              priceSnapshot: service.price,
              durationMinutesSnapshot: service.durationMinutes,
              totalSessions: dto.totalSessions,
              completedSessions: 0,
              startDate: parsedStartDate.utcMidnight,
              workingDays: normalizedWorkingDays,
              startTime: localTime,
              timezone: timeZone,
              status: ServiceAssignmentStatus.ACTIVE,
              version: 0,
              createdByUserId: user.id,
            },
            select: SERVICE_ASSIGNMENT_SELECT,
          });

          const { rows, intervals } = this.scheduling.buildReservationRows({
            assignmentId: assignment.id,
            childId: dto.childId,
            parentId: billingParent.parentId,
            specialistId,
            serviceId: service.id,
            serviceNameSnapshot: service.name,
            priceSnapshot: service.price,
            durationMinutesSnapshot: service.durationMinutes,
            dates,
            localTime,
            timeZone,
          });

          conflictContext = { childId: dto.childId, specialistId, intervals };

          await this.scheduling.assertTimedSlotsAvailable(tx, {
            specialistId,
            childId: dto.childId,
            intervals,
          });

          await tx.appointment.createMany({ data: rows });

          await tx.activityLog.create({
            data: {
              userId: user.id,
              action: 'SERVICE_ASSIGNMENT_CREATED',
              entity: 'ServiceAssignment',
              entityId: assignment.id,
              description: `Assigned ${service.name} (${dto.totalSessions} sessions) to child ${dto.childId}`,
              metadata: {
                childId: dto.childId,
                serviceId: service.id,
                parentId: billingParent.parentId,
                totalSessions: dto.totalSessions,
                startDate: parsedStartDate.isoDate,
                startTime: localTime,
                reservationsCreated: rows.length,
              },
            },
          });

          const presented = presentServiceAssignment(assignment, user.role, rows.length);
          return {
            response: presented,
            resourceType: 'ServiceAssignment',
            resourceId: assignment.id,
          };
        },
      });

      return response;
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        await this.scheduling.rethrowMappedUniqueConflict(error, conflictContext);
      }
      throw error;
    }
  }

  async extend(
    assignmentId: string,
    dto: ExtendServiceAssignmentDto,
    user: RequestUser,
  ): Promise<ServiceAssignmentDto> {
    const maxSessions = this.maxAssignmentSessions();
    if (!Number.isInteger(dto.additionalSessions) || dto.additionalSessions < 1) {
      throw new BadRequestException({
        code: DomainErrorCode.VALIDATION_ERROR,
        message: "Qo'shiladigan seanslar soni kamida 1 ta butun son bo'lishi kerak",
      });
    }
    if (dto.additionalSessions > maxSessions) {
      throw new BadRequestException({
        code: DomainErrorCode.MAX_ASSIGNMENT_SESSIONS_EXCEEDED,
        message: `Bir martada qo'shiladigan seanslar soni ${maxSessions} tadan oshmasligi kerak`,
      });
    }

    const { specialistId: ownerSpecialistId } = await this.scheduling.authorizeOwnerSpecialist(user);
    let conflictContext: {
      childId: string;
      specialistId: string;
      intervals: ReturnType<AppointmentSchedulingService['buildReservationRows']>['intervals'];
    } = { childId: '', specialistId: ownerSpecialistId, intervals: [] };

    try {
      const { response } = await this.idempotency.execute<ServiceAssignmentDto>({
        scope: `user:${user.id}`,
        operationType: 'EXTEND_SERVICE_ASSIGNMENT',
        clientKey: dto.idempotencyKey,
        normalizedPayload: {
          assignmentId,
          additionalSessions: dto.additionalSessions,
        },
        authorize: async () => {
          await this.scheduling.authorizeOwnerSpecialist(user);
        },
        run: async (tx) => {
          await acquireCanonicalAdvisoryLocks(tx, [assignmentLockKey(assignmentId)]);

          const existing = await tx.serviceAssignment.findUnique({
            where: { id: assignmentId },
            select: SERVICE_ASSIGNMENT_SELECT,
          });
          if (!existing) {
            throw new NotFoundException({
              code: DomainErrorCode.ASSIGNMENT_NOT_FOUND,
              message: 'Xizmat biriktirish topilmadi',
            });
          }
          if (existing.status === ServiceAssignmentStatus.ARCHIVED) {
            throw new ConflictException({
              code: DomainErrorCode.ASSIGNMENT_ARCHIVED,
              message: "Arxivlangan xizmat biriktirishini uzaytirib bo'lmaydi",
            });
          }

          const newTotal = existing.totalSessions + dto.additionalSessions;
          if (newTotal > maxSessions) {
            throw new BadRequestException({
              code: DomainErrorCode.MAX_ASSIGNMENT_SESSIONS_EXCEEDED,
              message: `Jami seanslar soni ${maxSessions} tadan oshmasligi kerak`,
            });
          }

          const specialistId = existing.specialistId ?? ownerSpecialistId;
          await acquireCanonicalAdvisoryLocks(tx, [
            childLockKey(existing.childId),
            specialistLockKey(specialistId),
          ]);

          await this.scheduling.requireActiveChildAndService(tx, existing.childId, existing.serviceId);
          await this.scheduling.requireActiveSpecialist(tx, specialistId);

          const latestScheduled = await tx.appointment.findFirst({
            where: {
              assignmentId: existing.id,
              scheduledDate: { not: null },
            },
            orderBy: { scheduledDate: 'desc' },
            select: { scheduledDate: true },
          });

          const anchorIso = latestScheduled?.scheduledDate
            ? addCalendarDays(formatCalendarDate(latestScheduled.scheduledDate), 1)
            : formatCalendarDate(existing.startDate);

          const newDates = generateReservationDates(
            anchorIso,
            existing.workingDays,
            dto.additionalSessions,
            maxSessions,
          );

          const { rows, intervals } = this.scheduling.buildReservationRows({
            assignmentId: existing.id,
            childId: existing.childId,
            parentId: existing.parentId,
            specialistId,
            serviceId: existing.serviceId,
            serviceNameSnapshot: existing.serviceNameSnapshot,
            priceSnapshot: existing.priceSnapshot,
            durationMinutesSnapshot: existing.durationMinutesSnapshot,
            dates: newDates,
            localTime: existing.startTime,
            timeZone: existing.timezone,
          });

          conflictContext = { childId: existing.childId, specialistId, intervals };

          await this.scheduling.assertTimedSlotsAvailable(tx, {
            specialistId,
            childId: existing.childId,
            intervals,
          });

          // Snapshots (name, price, duration) and completedSessions MUST NOT mutate on extend.
          const updated = await tx.serviceAssignment.update({
            where: { id: existing.id },
            data: {
              totalSessions: newTotal,
              status: ServiceAssignmentStatus.ACTIVE,
              version: { increment: 1 },
            },
            select: SERVICE_ASSIGNMENT_SELECT,
          });

          await tx.appointment.createMany({ data: rows });

          const reservedSessions = await tx.appointment.count({
            where: {
              assignmentId: existing.id,
              status: { in: PENDING_RESERVATION_STATUSES },
            },
          });

          await tx.activityLog.create({
            data: {
              userId: user.id,
              action: 'SERVICE_ASSIGNMENT_EXTENDED',
              entity: 'ServiceAssignment',
              entityId: existing.id,
              description: `Extended assignment by ${dto.additionalSessions} sessions (total ${newTotal})`,
              metadata: {
                previousTotal: existing.totalSessions,
                additionalSessions: dto.additionalSessions,
                newTotal,
              },
            },
          });

          const presented = presentServiceAssignment(updated, user.role, reservedSessions);
          return {
            response: presented,
            resourceType: 'ServiceAssignment',
            resourceId: updated.id,
          };
        },
      });

      return response;
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        await this.scheduling.rethrowMappedUniqueConflict(error, conflictContext);
      }
      throw error;
    }
  }

  async listForChild(childId: string, user: RequestUser): Promise<ServiceAssignmentDto[]> {
    if (
      user.role !== Role.SUPER_ADMIN &&
      user.role !== Role.ADMIN &&
      user.role !== Role.PARENT
    ) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: "Bolaning xizmat biriktirishlarini ko'rishga ruxsat yo'q",
      });
    }

    await this.access.assertChildAccess(user, childId);

    const assignments = await this.prisma.serviceAssignment.findMany({
      where: { childId },
      select: SERVICE_ASSIGNMENT_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });

    if (assignments.length === 0) return [];

    const reservedCounts = await this.prisma.appointment.groupBy({
      by: ['assignmentId'],
      where: {
        assignmentId: { in: assignments.map((item) => item.id) },
        status: { in: PENDING_RESERVATION_STATUSES },
      },
      _count: { id: true },
    });

    const countByAssignment = new Map<string, number>();
    for (const row of reservedCounts) {
      if (row.assignmentId) {
        countByAssignment.set(row.assignmentId, row._count.id);
      }
    }

    return assignments.map((item) =>
      presentServiceAssignment(item, user.role, countByAssignment.get(item.id) ?? 0),
    );
  }
}
