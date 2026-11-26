import { BadRequestException } from '@nestjs/common';
import { DomainErrorCode } from '../errors/domain-codes';

export const DEFAULT_CENTER_TIMEZONE = 'Asia/Tashkent';

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const WEEKDAY_SHORT_TO_JS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ParsedCalendarDate {
  year: number;
  month: number;
  day: number;
  isoDate: string;
  utcMidnight: Date;
}

export interface ParsedLocalTime {
  hours: number;
  minutes: number;
  formatted: string;
}

export interface LocalDateTimeParts {
  date: string;
  time: string;
  jsWeekday: number;
}

export function assertValidTimeZone(timeZone: string): string {
  const normalized = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (!normalized) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_TIMEZONE,
      message: "Markaz vaqt mintaqasi noto'g'ri sozlangan",
    });
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: normalized }).format(new Date(0));
    return normalized;
  } catch {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_TIMEZONE,
      message: "Markaz vaqt mintaqasi noto'g'ri sozlangan",
    });
  }
}

export function parseCalendarDate(value: string): ParsedCalendarDate {
  if (typeof value !== 'string') {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE,
      message: "Sana YYYY-MM-DD formatida bo'lishi kerak",
    });
  }
  const match = CALENDAR_DATE_RE.exec(value.trim());
  if (!match) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE,
      message: "Sana YYYY-MM-DD formatida bo'lishi kerak",
    });
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE,
      message: "Sana kalendarda mavjud emas",
    });
  }

  const utcMidnight = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    utcMidnight.getUTCFullYear() !== year ||
    utcMidnight.getUTCMonth() !== month - 1 ||
    utcMidnight.getUTCDate() !== day
  ) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE,
      message: "Sana kalendarda mavjud emas",
    });
  }

  return {
    year,
    month,
    day,
    isoDate: match[0],
    utcMidnight,
  };
}

export function formatCalendarDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addCalendarDays(isoDate: string, days: number): string {
  const parsed = parseCalendarDate(isoDate);
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  return formatCalendarDate(shifted);
}

/**
 * Returns JS weekday 0..6 (0=Sunday, 1=Monday, ..., 6=Saturday)
 * for a validated YYYY-MM-DD calendar date.
 */
export function jsWeekdayFromCalendarDate(isoDate: string): number {
  return parseCalendarDate(isoDate).utcMidnight.getUTCDay();
}

export function parseLocalTime(value: string): ParsedLocalTime {
  if (typeof value !== 'string') {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_TIME,
      message: "Vaqt HH:mm formatida bo'lishi kerak",
    });
  }
  const match = LOCAL_TIME_RE.exec(value.trim());
  if (!match) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_TIME,
      message: "Vaqt HH:mm formatida bo'lishi kerak",
    });
  }
  return {
    hours: Number(match[1]),
    minutes: Number(match[2]),
    formatted: match[0],
  };
}

/**
 * Validates workingDays in JS 0..6 format: non-empty, integers 0..6, no duplicates.
 * Returns canonical sorted ascending copy.
 */
export function normalizeWorkingDays(workingDays: unknown): number[] {
  if (!Array.isArray(workingDays) || workingDays.length === 0) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_WORKING_DAYS,
      message: "Kamida bitta ish kuni (0..6) tanlanishi kerak",
    });
  }

  const seen = new Set<number>();
  for (const day of workingDays) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_WORKING_DAYS,
        message: "Ish kunlari faqat 0..6 (Yakshanba..Shanba) butun sonlaridan iborat bo'lishi kerak",
      });
    }
    if (seen.has(day)) {
      throw new BadRequestException({
        code: DomainErrorCode.DUPLICATE_WORKING_DAYS,
        message: "Ish kunlarida takroriy kunlar bo'lishi mumkin emas",
      });
    }
    seen.add(day);
  }

  return [...seen].sort((left, right) => left - right);
}

/**
 * Generates exact count YYYY-MM-DD reservation dates matching workingDays (0..6)
 * starting on or after startDateIso, bounded to guarantee termination.
 */
export function generateReservationDates(
  startDateIso: string,
  workingDays: readonly number[],
  count: number,
  maxSessions: number,
): string[] {
  if (!Number.isInteger(count) || count < 1) {
    throw new BadRequestException({
      code: DomainErrorCode.VALIDATION_ERROR,
      message: "Seanslar soni kamida 1 ta butun son bo'lishi kerak",
    });
  }
  if (count > maxSessions) {
    throw new BadRequestException({
      code: DomainErrorCode.MAX_ASSIGNMENT_SESSIONS_EXCEEDED,
      message: `Biriktirishda seanslar soni ${maxSessions} tadan oshmasligi kerak`,
    });
  }

  const normalizedDays = normalizeWorkingDays(workingDays);
  const allowed = new Set<number>(normalizedDays);
  const start = parseCalendarDate(startDateIso);

  const dates: string[] = [];
  const maxIterations = count * 7 + 7;

  for (let offset = 0; offset < maxIterations && dates.length < count; offset += 1) {
    const candidate = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    if (allowed.has(candidate.getUTCDay())) {
      dates.push(formatCalendarDate(candidate));
    }
  }

  if (dates.length !== count) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_WORKING_DAYS,
      message: 'Tanlangan kunlar asosida kerakli miqdordagi sanalarni hisoblab bo‘lmadi',
    });
  }

  return dates;
}

function formatZonedParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
  weekday: string;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(date);
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      lookup[part.type] = part.value;
    }
  }
  return {
    year: Number(lookup.year),
    month: Number(lookup.month),
    day: Number(lookup.day),
    hours: Number(lookup.hour) % 24,
    minutes: Number(lookup.minute),
    seconds: Number(lookup.second),
    weekday: lookup.weekday ?? '',
  };
}

function timeZoneOffsetMs(utcTimestampMs: number, timeZone: string): number {
  const parts = formatZonedParts(new Date(utcTimestampMs), timeZone);
  const asUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hours,
    parts.minutes,
    parts.seconds,
  );
  return asUtcMs - utcTimestampMs;
}

/**
 * Converts a local calendar date + HH:mm time in the given center IANA timezone
 * into the exact UTC Date instant, independent of host OS timezone.
 */
export function localDateAndTimeToUtc(
  isoDate: string,
  localTime: string,
  timeZone: string = DEFAULT_CENTER_TIMEZONE,
): Date {
  const tz = assertValidTimeZone(timeZone);
  const date = parseCalendarDate(isoDate);
  const time = parseLocalTime(localTime);

  const wallAsUtcMs = Date.UTC(date.year, date.month - 1, date.day, time.hours, time.minutes, 0, 0);
  const offset1 = timeZoneOffsetMs(wallAsUtcMs, tz);
  let candidateMs = wallAsUtcMs - offset1;
  const offset2 = timeZoneOffsetMs(candidateMs, tz);
  if (offset2 !== offset1) {
    candidateMs = wallAsUtcMs - offset2;
  }
  return new Date(candidateMs);
}

export function utcToLocalParts(
  utcDate: Date,
  timeZone: string = DEFAULT_CENTER_TIMEZONE,
): LocalDateTimeParts {
  const tz = assertValidTimeZone(timeZone);
  const parts = formatZonedParts(utcDate, tz);
  const date = `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  const time = `${String(parts.hours).padStart(2, '0')}:${String(parts.minutes).padStart(2, '0')}`;
  const jsWeekday = WEEKDAY_SHORT_TO_JS[parts.weekday];
  if (jsWeekday === undefined) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_TIMEZONE,
      message: "Vaqt mintaqasidan hafta kunini aniqlab bo'lmadi",
    });
  }
  return { date, time, jsWeekday };
}

export function parseQueryRangeBound(
  raw: string,
  bound: 'from' | 'to',
  timeZone: string = DEFAULT_CENTER_TIMEZONE,
): { calendarDate: string; utcInstant: Date } {
  const tz = assertValidTimeZone(timeZone);
  const trimmed = raw.trim();
  if (!trimmed.includes('T')) {
    const parsed = parseCalendarDate(trimmed);
    if (bound === 'from') {
      return {
        calendarDate: parsed.isoDate,
        utcInstant: localDateAndTimeToUtc(parsed.isoDate, '00:00', tz),
      };
    }
    const nextDay = addCalendarDays(parsed.isoDate, 1);
    return {
      calendarDate: parsed.isoDate,
      utcInstant: new Date(localDateAndTimeToUtc(nextDay, '00:00', tz).getTime() - 1),
    };
  }

  const instant = new Date(trimmed);
  if (Number.isNaN(instant.getTime())) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE,
      message: "Sana filtri noto'g'ri formatda",
    });
  }
  return {
    calendarDate: utcToLocalParts(instant, tz).date,
    utcInstant: instant,
  };
}

export const MAX_QUERY_DATE_RANGE_DAYS = 1827; // ~5 years hard server upper bound

export function assertMaxDateRangeSpan(
  from: Date | undefined,
  to: Date | undefined,
  maxDays: number = MAX_QUERY_DATE_RANGE_DAYS,
): void {
  if (!from || !to) return;
  if (from > to) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE_RANGE,
      message: "Boshlanish sanasi tugash sanasidan katta bo'lmasligi kerak",
    });
  }
  const maxSpanMs = maxDays * 86_400_000;
  if (to.getTime() - from.getTime() > maxSpanMs) {
    throw new BadRequestException({
      code: DomainErrorCode.INVALID_DATE_RANGE,
      message: `Sana oralig'i ${maxDays} kundan oshmasligi kerak`,
    });
  }
}
