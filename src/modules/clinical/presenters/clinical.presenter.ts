import { InternalServerErrorException } from '@nestjs/common';
import { AttendanceStatus, Prisma, Role } from '@prisma/client';

export const CLINICAL_CHILD_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
} satisfies Prisma.ChildSelect;

export const CLINICAL_SPECIALIST_SELECT = {
  id: true,
  user: { select: { fullName: true } },
} satisfies Prisma.SpecialistSelect;

export const ASSESSMENT_INCLUDE = {
  child: { select: CLINICAL_CHILD_SELECT },
  specialist: { select: CLINICAL_SPECIALIST_SELECT },
} satisfies Prisma.AssessmentInclude;

export const PROGRESS_INCLUDE = {
  child: { select: CLINICAL_CHILD_SELECT },
  specialist: { select: CLINICAL_SPECIALIST_SELECT },
  createdBy: { select: { id: true, fullName: true, role: true } },
} satisfies Prisma.ProgressEntryInclude;

export const ATTENDANCE_INCLUDE = {
  child: { select: CLINICAL_CHILD_SELECT },
  specialist: { select: CLINICAL_SPECIALIST_SELECT },
  appointment: {
    select: {
      id: true,
      startAt: true,
      endAt: true,
      status: true,
      service: { select: { id: true, name: true, durationMinutes: true } },
    },
  },
} satisfies Prisma.AttendanceInclude;

export type AssessmentWithRelations = Prisma.AssessmentGetPayload<{
  include: typeof ASSESSMENT_INCLUDE;
}>;

export type ProgressWithRelations = Prisma.ProgressEntryGetPayload<{
  include: typeof PROGRESS_INCLUDE;
}>;

export type AttendanceWithRelations = Prisma.AttendanceGetPayload<{
  include: typeof ATTENDANCE_INCLUDE;
}>;

export interface AssessmentScoresDto {
  movement: number | null;
  coordination: number | null;
  flexibility: number | null;
  activityTolerance: number | null;
  sessionResponse: number | null;
}

export interface AssessmentLegacyTextDto {
  movement: string | null;
  coordination: string | null;
  flexibility: string | null;
  activityTolerance: string | null;
  sessionResponse: string | null;
}

export function presentAssessmentDto(row: AssessmentWithRelations) {
  if (!row.child || !row.specialist?.user) {
    throw new InternalServerErrorException('Assessment relation integrity violation');
  }

  const movementScore = row.movementScore ?? null;
  const coordinationScore = row.coordinationScore ?? null;
  const flexibilityScore = row.flexibilityScore ?? null;
  const activityToleranceScore = row.activityToleranceScore ?? null;
  const sessionResponseScore = row.sessionResponseScore ?? null;

  const legacyText: AssessmentLegacyTextDto = {
    movement: row.movement ?? null,
    coordination: row.coordination ?? null,
    flexibility: row.flexibility ?? null,
    activityTolerance: row.activityTolerance ?? null,
    sessionResponse: row.sessionResponse ?? null,
  };

  const scores: AssessmentScoresDto = {
    movement: movementScore,
    coordination: coordinationScore,
    flexibility: flexibilityScore,
    activityTolerance: activityToleranceScore,
    sessionResponse: sessionResponseScore,
  };

  return {
    id: row.id,
    childId: row.childId,
    specialistId: row.specialistId,
    movement: row.movement,
    coordination: row.coordination,
    flexibility: row.flexibility,
    activityTolerance: row.activityTolerance,
    sessionResponse: row.sessionResponse,
    movementScore,
    coordinationScore,
    flexibilityScore,
    activityToleranceScore,
    sessionResponseScore,
    scores,
    legacyText,
    professionalObservation: row.professionalObservation,
    assessedAt: row.assessedAt,
    assessmentDate: row.assessedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    child: {
      ...row.child,
      fullName: `${row.child.firstName} ${row.child.lastName}`.trim(),
    },
    specialist: {
      ...row.specialist,
      fullName: row.specialist.user.fullName,
    },
  };
}

export function presentProgressDto(row: ProgressWithRelations) {
  if (!row.child || !row.specialist?.user) {
    throw new InternalServerErrorException('Progress relation integrity violation');
  }

  const author: { id: string; fullName: string; role: Role } | null = row.createdBy
    ? {
        id: row.createdBy.id,
        fullName: row.createdBy.fullName,
        role: row.createdBy.role,
      }
    : null;

  return {
    id: row.id,
    childId: row.childId,
    specialistId: row.specialistId,
    createdById: row.createdById ?? author?.id ?? null,
    authorUserId: author?.id ?? row.createdById ?? null,
    author,
    recordedBy: author ? author.fullName : null,
    title: row.title,
    description: row.description,
    occurredAt: row.occurredAt,
    progressDate: row.occurredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    child: {
      ...row.child,
      fullName: `${row.child.firstName} ${row.child.lastName}`.trim(),
    },
    specialist: {
      ...row.specialist,
      fullName: row.specialist.user.fullName,
    },
  };
}

export function presentAttendanceDto(
  row: AttendanceWithRelations | {
    id: string;
    childId: string;
    specialistId: string | null;
    appointmentId: string | null;
    date: Date;
    status: AttendanceStatus;
    note: string | null;
    createdAt: Date;
    updatedAt: Date;
    child: { id: string; firstName: string; lastName: string } | null;
    specialist: { id: string; user: { fullName: string } } | null;
    appointment?: {
      id: string;
      startAt: Date | null;
      endAt: Date | null;
      status: string;
      service: { id: string; name: string; durationMinutes: number };
    } | null;
  },
) {
  if (!row.child) {
    throw new InternalServerErrorException('Attendance child relation integrity violation');
  }
  return {
    ...row,
    child: {
      ...row.child,
      fullName: `${row.child.firstName} ${row.child.lastName}`.trim(),
    },
    specialist: row.specialist
      ? {
          ...row.specialist,
          fullName: row.specialist.user.fullName,
        }
      : null,
  };
}
