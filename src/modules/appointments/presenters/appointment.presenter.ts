import { AppointmentStatus, AttendanceStatus, Prisma, Role } from '@prisma/client';
import {
  DEFAULT_CENTER_TIMEZONE,
  formatCalendarDate,
  utcToLocalParts,
} from '../../../common/time/center-time.util';

export const APPOINTMENT_SELECT = {
  id: true,
  assignmentId: true,
  childId: true,
  parentId: true,
  specialistId: true,
  serviceId: true,
  serviceNameSnapshot: true,
  priceSnapshot: true,
  durationMinutesSnapshot: true,
  scheduledDate: true,
  scheduledLocalTime: true,
  startAt: true,
  endAt: true,
  timezone: true,
  status: true,
  attendanceStatus: true,
  actualArrivalTime: true,
  rescheduledFromId: true,
  version: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  child: {
    select: {
      firstName: true,
      lastName: true,
    },
  },
  specialist: {
    select: {
      user: {
        select: {
          fullName: true,
        },
      },
    },
  },
  service: {
    select: {
      name: true,
      price: true,
      durationMinutes: true,
    },
  },
} satisfies Prisma.AppointmentSelect;

export type SelectedAppointmentRow = Prisma.AppointmentGetPayload<{
  select: typeof APPOINTMENT_SELECT;
}>;

export interface AppointmentDto {
  id: string;
  assignmentId: string | null;
  childId: string;
  childName: string;
  parentId: string;
  specialistId: string;
  specialistName: string;
  serviceId: string;
  serviceName: string;
  price?: number;
  durationMinutes: number;
  date: string;
  scheduledDate: string | null;
  startTime: string | null;
  endTime: string | null;
  startAt: string | null;
  endAt: string | null;
  timezone: string;
  status: AppointmentStatus;
  attendanceStatus: AttendanceStatus | null;
  actualArrivalTime: string | null;
  rescheduledFromId: string | null;
  notes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export function canViewAppointmentPrice(viewerRole: Role): boolean {
  return (
    viewerRole === Role.SUPER_ADMIN ||
    viewerRole === Role.ADMIN ||
    viewerRole === Role.PARENT
  );
}

/**
 * Maps an Appointment row into a flat frontend-compatible DTO.
 * Handles legacy rows safely when scheduledDate, snapshots, or startAt are NULL.
 */
export function presentAppointment(
  row: SelectedAppointmentRow,
  viewerRole: Role,
): AppointmentDto {
  const timeZone = row.timezone || DEFAULT_CENTER_TIMEZONE;
  const scheduledDate = row.scheduledDate ? formatCalendarDate(row.scheduledDate) : null;
  const date =
    scheduledDate ?? utcToLocalParts(row.startAt ?? row.createdAt, timeZone).date;

  const startTime =
    row.scheduledLocalTime ??
    (row.startAt ? utcToLocalParts(row.startAt, timeZone).time : null);
  const endTime = row.endAt ? utcToLocalParts(row.endAt, timeZone).time : null;

  const serviceName = row.serviceNameSnapshot ?? row.service?.name ?? 'Xizmat';
  const durationMinutes =
    row.durationMinutesSnapshot ?? row.service?.durationMinutes ?? 45;
  const resolvedPrice = row.priceSnapshot ?? row.service?.price;

  const dto: AppointmentDto = {
    id: row.id,
    assignmentId: row.assignmentId,
    childId: row.childId,
    childName: row.child
      ? `${row.child.firstName} ${row.child.lastName}`.trim()
      : '',
    parentId: row.parentId,
    specialistId: row.specialistId,
    specialistName: row.specialist?.user?.fullName ?? '',
    serviceId: row.serviceId,
    serviceName,
    durationMinutes,
    date,
    scheduledDate,
    startTime,
    endTime,
    startAt: row.startAt ? row.startAt.toISOString() : null,
    endAt: row.endAt ? row.endAt.toISOString() : null,
    timezone: timeZone,
    status: row.status,
    attendanceStatus: row.attendanceStatus,
    actualArrivalTime: row.actualArrivalTime ? row.actualArrivalTime.toISOString() : null,
    rescheduledFromId: row.rescheduledFromId,
    notes: row.notes,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };

  if (canViewAppointmentPrice(viewerRole) && typeof resolvedPrice === 'number') {
    dto.price = resolvedPrice;
  }

  return dto;
}
