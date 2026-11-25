import { Prisma, Role, ServiceAssignmentStatus } from '@prisma/client';
import { formatCalendarDate } from '../../../common/time/center-time.util';

export const SERVICE_ASSIGNMENT_SELECT = {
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
  startDate: true,
  workingDays: true,
  startTime: true,
  timezone: true,
  status: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ServiceAssignmentSelect;

export type SelectedServiceAssignmentRow = Prisma.ServiceAssignmentGetPayload<{
  select: typeof SERVICE_ASSIGNMENT_SELECT;
}>;

export interface ServiceAssignmentDto {
  id: string;
  childId: string;
  parentId: string;
  serviceId: string;
  specialistId: string | null;
  serviceName: string;
  price?: number;
  durationMinutes: number;
  totalSessions: number;
  completedSessions: number;
  remainingSessions: number;
  reservedSessions: number;
  startDate: string;
  workingDays: number[];
  startTime: string | null;
  timezone: string;
  status: ServiceAssignmentStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function canViewAssignmentPrice(viewerRole: Role): boolean {
  return (
    viewerRole === Role.SUPER_ADMIN ||
    viewerRole === Role.ADMIN ||
    viewerRole === Role.PARENT
  );
}

export function presentServiceAssignment(
  row: SelectedServiceAssignmentRow,
  viewerRole: Role,
  reservedSessions: number,
): ServiceAssignmentDto {
  const dto: ServiceAssignmentDto = {
    id: row.id,
    childId: row.childId,
    parentId: row.parentId,
    serviceId: row.serviceId,
    specialistId: row.specialistId,
    serviceName: row.serviceNameSnapshot,
    durationMinutes: row.durationMinutesSnapshot,
    totalSessions: row.totalSessions,
    completedSessions: row.completedSessions,
    remainingSessions: Math.max(0, row.totalSessions - row.completedSessions),
    reservedSessions,
    startDate: formatCalendarDate(row.startDate),
    workingDays: [...row.workingDays],
    startTime: row.startTime,
    timezone: row.timezone,
    status: row.status,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };

  if (canViewAssignmentPrice(viewerRole)) {
    dto.price = row.priceSnapshot;
  }

  return dto;
}
