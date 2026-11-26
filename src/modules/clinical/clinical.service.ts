import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppointmentStatus, AttendanceStatus, Prisma, Role, SpecialistStatus } from '@prisma/client';
import { AccessService } from '../../common/services/access.service';
import { assertMaxDateRangeSpan } from '../../common/time/center-time.util';
import { RequestUser } from '../../common/types/request-user.type';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  ASSESSMENT_INCLUDE,
  ATTENDANCE_INCLUDE,
  PROGRESS_INCLUDE,
  presentAssessmentDto,
  presentAttendanceDto,
  presentProgressDto,
} from './presenters/clinical.presenter';
import {
  AttendanceListQueryDto,
  ChildClinicalHistoryQueryDto,
  ClinicalListQueryDto,
  CreateAssessmentDto,
  CreateAttendanceDto,
  CreateProgressDto,
  UpdateAssessmentDto,
  UpdateAttendanceDto,
  UpdateProgressDto,
} from './dto/clinical.dto';

@Injectable()
export class ClinicalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly notifications: NotificationsService,
  ) {}

  async attendance(dto: CreateAttendanceDto, user: RequestUser) {
    await this.access.assertChildAccess(user, dto.childId);
    const appointment = dto.appointmentId
      ? await this.prisma.appointment.findUnique({ where: { id: dto.appointmentId } })
      : null;
    if (dto.appointmentId && !appointment) throw new NotFoundException('Appointment not found');
    if (appointment && appointment.childId !== dto.childId) {
      throw new BadRequestException('Appointment belongs to another child');
    }
    const closedAppointmentStatuses: AppointmentStatus[] = [
      AppointmentStatus.CANCELLED,
      AppointmentStatus.COMPLETED,
      AppointmentStatus.NO_SHOW,
    ];
    if (appointment && closedAppointmentStatuses.includes(appointment.status)) {
      throw new BadRequestException('Attendance cannot be recorded for this appointment status');
    }
    let specialistId: string | undefined;
    if (user.role === Role.SPECIALIST) {
      specialistId = await this.access.currentSpecialistId(user.id);
      if (appointment && appointment.specialistId !== specialistId) {
        throw new ForbiddenException('Appointment belongs to another specialist');
      }
    }
    else if (dto.specialistId) {
      specialistId = dto.specialistId;
      await this.assertSpecialistChild(specialistId, dto.childId);
    }
    if (appointment) {
      if (dto.specialistId && dto.specialistId !== appointment.specialistId) {
        throw new BadRequestException('Attendance specialist must match the appointment');
      }
      specialistId = appointment.specialistId;
    }
    const date = dto.date
      ? this.requireNotFuture(dto.date, 'Attendance date')
      : appointment?.startAt
        ? this.requireNotFuture(appointment.startAt.toISOString(), 'Attendance date')
        : new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const attendance = await tx.attendance.create({
        data: {
          appointmentId: dto.appointmentId,
          childId: dto.childId,
          specialistId,
          status: dto.status,
          note: dto.note,
          date,
        },
      });
      if (appointment) {
        const completed = dto.status === AttendanceStatus.PRESENT || dto.status === AttendanceStatus.LATE;
        await tx.appointment.update({
          where: { id: appointment.id },
          data: { status: completed ? AppointmentStatus.COMPLETED : AppointmentStatus.NO_SHOW },
        });
      }
      return tx.attendance.findUniqueOrThrow({
        where: { id: attendance.id },
        include: ATTENDANCE_INCLUDE,
      });
    });
    return presentAttendanceDto(result);
  }

  async updateAttendance(id: string, dto: UpdateAttendanceDto, user: RequestUser) {
    const row = await this.prisma.attendance.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Attendance not found');
    if (row.specialistId) await this.assertSpecialistOwner(row.specialistId, user);
    else if (user.role === Role.SPECIALIST) {
      throw new ForbiddenException('Only administrators or assigned specialists can update attendance');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.attendance.update({ where: { id }, data: dto });
      if (row.appointmentId) {
        const completed = dto.status === AttendanceStatus.PRESENT || dto.status === AttendanceStatus.LATE;
        await tx.appointment.update({
          where: { id: row.appointmentId },
          data: { status: completed ? AppointmentStatus.COMPLETED : AppointmentStatus.NO_SHOW },
        });
      }
      return tx.attendance.findUniqueOrThrow({
        where: { id: updated.id },
        include: ATTENDANCE_INCLUDE,
      });
    });
    return presentAttendanceDto(result);
  }

  async attendances(childId: string, user: RequestUser, query?: Partial<ChildClinicalHistoryQueryDto>) {
    await this.access.assertChildAccess(user, childId);
    const safePage = Math.max(1, Math.trunc(query?.page ?? 1));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(query?.limit ?? 50)));
    const where: Prisma.AttendanceWhereInput = {
      childId,
      ...(query?.from || query?.to ? { date: this.dateRange(query?.from, query?.to) } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where,
        include: ATTENDANCE_INCLUDE,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.attendance.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentAttendanceDto(row)),
      meta: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async listAttendance(query: AttendanceListQueryDto, user: RequestUser) {
    const access = await this.attendanceAccessWhere(user, query.specialistId);
    const where: Prisma.AttendanceWhereInput = {
      ...access,
      childId: query.childId,
      appointmentId: query.appointmentId,
      status: query.status,
      date: this.dateRange(query.from, query.to),
    };
    const safeLimit = Math.min(100, Math.max(1, query.limit));
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where,
        include: ATTENDANCE_INCLUDE,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.attendance.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentAttendanceDto(row)),
      meta: { page: query.page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async assessments(childId: string, user: RequestUser, query?: Partial<ChildClinicalHistoryQueryDto>) {
    await this.access.assertChildAccess(user, childId);
    const safePage = Math.max(1, Math.trunc(query?.page ?? 1));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(query?.limit ?? 50)));
    const where: Prisma.AssessmentWhereInput = {
      childId,
      ...(query?.from || query?.to ? { assessedAt: this.dateRange(query?.from, query?.to) } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.assessment.findMany({
        where,
        include: ASSESSMENT_INCLUDE,
        orderBy: [{ assessedAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.assessment.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentAssessmentDto(row)),
      meta: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async listAssessments(query: ClinicalListQueryDto, user: RequestUser) {
    const where = await this.assessmentWhere(query, user);
    const safeLimit = Math.min(100, Math.max(1, query.limit));
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.assessment.findMany({
        where,
        include: ASSESSMENT_INCLUDE,
        orderBy: [{ assessedAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.assessment.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentAssessmentDto(row)),
      meta: { page: query.page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async assessmentById(id: string, user: RequestUser) {
    const row = await this.prisma.assessment.findUnique({ where: { id }, include: ASSESSMENT_INCLUDE });
    if (!row) throw new NotFoundException('Assessment not found');
    await this.access.assertChildAccess(user, row.childId);
    return presentAssessmentDto(row);
  }

  async createAssessment(dto: CreateAssessmentDto, user: RequestUser) {
    await this.access.assertChildAccess(user, dto.childId);
    const specialistId = await this.resolveSpecialist(dto.specialistId, user);
    await this.assertSpecialistChild(specialistId, dto.childId);
    const assessedAt = dto.assessedAt ? this.requireNotFuture(dto.assessedAt, 'Assessment date') : new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const row = await tx.assessment.create({ data: { ...dto, specialistId, assessedAt }, include: ASSESSMENT_INCLUDE });
      await this.notifyParents(dto.childId, 'ASSESSMENT', 'New assessment available', 'A specialist added an assessment update.', row.id, tx);
      return row;
    });
    return presentAssessmentDto(result);
  }

  async updateAssessment(id: string, dto: UpdateAssessmentDto, user: RequestUser) {
    const row = await this.prisma.assessment.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Assessment not found');
    await this.assertSpecialistOwner(row.specialistId, user);
    const updated = await this.prisma.assessment.update({ where: { id }, data: dto, include: ASSESSMENT_INCLUDE });
    return presentAssessmentDto(updated);
  }

  async progress(childId: string, user: RequestUser, query?: Partial<ChildClinicalHistoryQueryDto>) {
    await this.access.assertChildAccess(user, childId);
    const safePage = Math.max(1, Math.trunc(query?.page ?? 1));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(query?.limit ?? 50)));
    const where: Prisma.ProgressEntryWhereInput = {
      childId,
      ...(query?.from || query?.to ? { occurredAt: this.dateRange(query?.from, query?.to) } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.progressEntry.findMany({
        where,
        include: PROGRESS_INCLUDE,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.progressEntry.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentProgressDto(row)),
      meta: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async listProgress(query: ClinicalListQueryDto, user: RequestUser) {
    const where = await this.progressWhere(query, user);
    const safeLimit = Math.min(100, Math.max(1, query.limit));
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.progressEntry.findMany({
        where,
        include: PROGRESS_INCLUDE,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.progressEntry.count({ where }),
    ]);
    return {
      items: rows.map((row) => presentProgressDto(row)),
      meta: { page: query.page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async progressById(id: string, user: RequestUser) {
    const row = await this.prisma.progressEntry.findUnique({ where: { id }, include: PROGRESS_INCLUDE });
    if (!row) throw new NotFoundException('Progress entry not found');
    await this.access.assertChildAccess(user, row.childId);
    return presentProgressDto(row);
  }

  async createProgress(dto: CreateProgressDto, user: RequestUser) {
    await this.access.assertChildAccess(user, dto.childId);
    const specialistId = await this.resolveSpecialist(dto.specialistId, user);
    await this.assertSpecialistChild(specialistId, dto.childId);
    const occurredAt = dto.occurredAt ? this.requireNotFuture(dto.occurredAt, 'Progress date') : new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const row = await tx.progressEntry.create({
        data: { ...dto, specialistId, occurredAt, createdById: user.id },
        include: PROGRESS_INCLUDE,
      });
      await this.notifyParents(dto.childId, 'PROGRESS', 'New progress update', 'A specialist added a progress update.', row.id, tx);
      return row;
    });
    return presentProgressDto(result);
  }

  async updateProgress(id: string, dto: UpdateProgressDto, user: RequestUser) {
    const row = await this.prisma.progressEntry.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Progress entry not found');
    await this.assertSpecialistOwner(row.specialistId, user);
    const occurredAt = dto.occurredAt ? this.requireNotFuture(dto.occurredAt, 'Progress date') : undefined;
    const updated = await this.prisma.progressEntry.update({
      where: { id }, data: { ...dto, occurredAt }, include: PROGRESS_INCLUDE,
    });
    return presentProgressDto(updated);
  }

  private async assessmentWhere(query: ClinicalListQueryDto, user: RequestUser): Promise<Prisma.AssessmentWhereInput> {
    const access = await this.clinicalAccessWhere(user, query.specialistId);
    return { ...access, childId: query.childId, assessedAt: this.dateRange(query.from, query.to) };
  }

  private async progressWhere(query: ClinicalListQueryDto, user: RequestUser): Promise<Prisma.ProgressEntryWhereInput> {
    const access = await this.clinicalAccessWhere(user, query.specialistId);
    return { ...access, childId: query.childId, occurredAt: this.dateRange(query.from, query.to) };
  }

  private async clinicalAccessWhere(
    user: RequestUser,
    requestedSpecialistId?: string,
  ): Promise<{ specialistId?: string; child?: Prisma.ChildWhereInput }> {
    if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) return { specialistId: requestedSpecialistId };
    if (user.role === Role.SPECIALIST) {
      const specialistId = await this.access.currentSpecialistId(user.id);
      if (requestedSpecialistId && requestedSpecialistId !== specialistId) {
        throw new ForbiddenException('Specialists may only view their own clinical records');
      }
      return { specialistId };
    }
    if (user.role === Role.PARENT) {
      return {
        specialistId: requestedSpecialistId,
        child: { parents: { some: { parent: { userId: user.id } } } },
      };
    }
    throw new ForbiddenException('Access denied');
  }

  private async attendanceAccessWhere(
    user: RequestUser,
    requestedSpecialistId?: string,
  ): Promise<Prisma.AttendanceWhereInput> {
    if (user.role === Role.SUPER_ADMIN || user.role === Role.ADMIN) {
      return { specialistId: requestedSpecialistId };
    }
    if (user.role === Role.SPECIALIST) {
      const specialistId = await this.access.currentSpecialistId(user.id);
      if (requestedSpecialistId && requestedSpecialistId !== specialistId) {
        throw new ForbiddenException('Specialists may only view their own attendance records');
      }
      return { specialistId };
    }
    if (user.role === Role.PARENT) {
      return {
        specialistId: requestedSpecialistId,
        child: { parents: { some: { parent: { userId: user.id } } } },
      };
    }
    throw new ForbiddenException('Access denied');
  }

  private dateRange(from?: string, to?: string): { gte?: Date; lte?: Date } | undefined {
    if (!from && !to) return undefined;
    const range: { gte?: Date; lte?: Date } = {};
    if (from) {
      const start = new Date(from);
      if (Number.isNaN(start.getTime())) throw new BadRequestException('from date is invalid');
      range.gte = start;
    }
    if (to) {
      const end = new Date(to);
      if (Number.isNaN(end.getTime())) throw new BadRequestException('to date is invalid');
      if (!to.includes('T')) end.setUTCHours(23, 59, 59, 999);
      range.lte = end;
    }
    if (range.gte && range.lte && range.gte > range.lte) throw new BadRequestException('from must be before or equal to to');
    assertMaxDateRangeSpan(range.gte, range.lte);
    return range;
  }

  private requireNotFuture(value: string, label: string): Date {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new BadRequestException(`${label} is invalid`);
    if (date.getTime() > Date.now()) throw new BadRequestException(`${label} cannot be in the future`);
    return date;
  }

  private async resolveSpecialist(requestedId: string | undefined, user: RequestUser): Promise<string> {
    if (user.role === Role.SPECIALIST) return this.access.currentSpecialistId(user.id);
    if (user.role === Role.ADMIN || user.role === Role.SUPER_ADMIN) {
      if (requestedId) return requestedId;
      const linked = await this.prisma.specialist.findUnique({
        where: { userId: user.id },
        select: { id: true, status: true },
      });
      if (!linked || linked.status !== SpecialistStatus.ACTIVE) {
        throw new ForbiddenException({
          code: 'OWNER_SPECIALIST_LINK_REQUIRED',
          message: 'Owner account is not linked to an active Specialist profile',
        });
      }
      return linked.id;
    }
    throw new ForbiddenException('A specialist profile is required');
  }

  private async assertSpecialistChild(specialistId: string, childId: string): Promise<void> {
    const [specialist, child] = await Promise.all([
      this.prisma.specialist.findUnique({ where: { id: specialistId }, select: { status: true } }),
      this.prisma.child.findUnique({ where: { id: childId }, select: { id: true } }),
    ]);
    if (!specialist || specialist.status !== 'ACTIVE') throw new ForbiddenException('Specialist must be active');
    if (!child) throw new NotFoundException('Child not found');
  }

  private async assertSpecialistOwner(specialistId: string, user: RequestUser): Promise<void> {
    if (user.role === Role.ADMIN || user.role === Role.SUPER_ADMIN) return;
    const mine = await this.access.currentSpecialistId(user.id);
    if (mine !== specialistId) throw new ForbiddenException('Only the assigned specialist may change this record');
  }

  private async notifyParents(
    childId: string,
    type: 'ASSESSMENT' | 'PROGRESS',
    title: string,
    message: string,
    entityId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const parents = await tx.childParent.findMany({ where: { childId }, select: { parent: { select: { userId: true } } } });
    await Promise.all(parents.map(({ parent }) => this.notifications.create({
      userId: parent.userId,
      type,
      title,
      message,
      relatedEntity: type === 'ASSESSMENT' ? 'Assessment' : 'ProgressEntry',
      relatedEntityId: entityId,
      dedupeKey: `${type.toLowerCase()}:${entityId}:${parent.userId}`,
      allowSms: false,
    }, tx)));
  }
}
