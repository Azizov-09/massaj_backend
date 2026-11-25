import {
  DEFAULT_CENTER_TIMEZONE,
  addCalendarDays,
  generateReservationDates,
  jsWeekdayFromCalendarDate,
  localDateAndTimeToUtc,
  normalizeWorkingDays,
  parseCalendarDate,
  parseLocalTime,
  parseQueryRangeBound,
  utcToLocalParts,
} from './center-time.util';

describe('center-time.util', () => {
  it('validates real calendar dates and rejects impossible dates like 2026-02-31', () => {
    expect(parseCalendarDate('2026-11-25').isoDate).toBe('2026-11-25');
    expect(parseCalendarDate('2024-02-29').isoDate).toBe('2024-02-29');

    for (const invalid of ['2026-02-31', '2026-02-29', '2025-02-29', '2026-04-31', '2026-13-01', '2026-2-5', 'bad']) {
      expect(() => parseCalendarDate(invalid)).toThrow();
    }
  });

  it('rejects empty, out-of-range, and duplicate workingDays and sorts valid ones', () => {
    expect(normalizeWorkingDays([5, 0, 1])).toEqual([0, 1, 5]);
    expect(() => normalizeWorkingDays([])).toThrow();
    expect(() => normalizeWorkingDays([1, 1])).toThrow();
    expect(() => normalizeWorkingDays([7])).toThrow();
    expect(() => normalizeWorkingDays([-1])).toThrow();
    expect(() => normalizeWorkingDays([1.5])).toThrow();
  });

  it('uses JS 0..6 weekday numbering including Sunday (0) and month/year boundaries', () => {
    // 2026-11-29 is Sunday (0)
    expect(jsWeekdayFromCalendarDate('2026-11-29')).toBe(0);
    // 2026-11-30 is Monday (1)
    expect(jsWeekdayFromCalendarDate('2026-11-30')).toBe(1);

    const sundayDates = generateReservationDates('2026-11-29', [0], 3, 100);
    expect(sundayDates).toEqual(['2026-11-29', '2026-12-06', '2026-12-13']);

    const yearRollover = generateReservationDates('2026-12-30', [3, 5, 1], 4, 100);
    // 2026-12-30 Wed (3), 2027-01-01 Fri (5), 2027-01-04 Mon (1), 2027-01-06 Wed (3)
    expect(yearRollover).toEqual(['2026-12-30', '2027-01-01', '2027-01-04', '2027-01-06']);

    const monthRollover = generateReservationDates('2026-01-30', [5, 1], 3, 100);
    // 2026-01-30 Fri (5), 2026-02-02 Mon (1), 2026-02-06 Fri (5)
    expect(monthRollover).toEqual(['2026-01-30', '2026-02-02', '2026-02-06']);
  });

  it('rejects zero, fractional, or excessive session counts cleanly without hanging', () => {
    expect(() => generateReservationDates('2026-11-25', [1], 0, 100)).toThrow();
    expect(() => generateReservationDates('2026-11-25', [1], -2, 100)).toThrow();
    expect(() => generateReservationDates('2026-11-25', [1], 2.5, 100)).toThrow();
    expect(() => generateReservationDates('2026-11-25', [1], 101, 100)).toThrow();
  });

  it('converts local time in Asia/Tashkent to exact UTC instant and back', () => {
    const startAt = localDateAndTimeToUtc('2026-11-29', '00:30', DEFAULT_CENTER_TIMEZONE);
    expect(startAt.toISOString()).toBe('2026-11-28T19:30:00.000Z');

    const local = utcToLocalParts(startAt, DEFAULT_CENTER_TIMEZONE);
    expect(local).toEqual({ date: '2026-11-29', time: '00:30', jsWeekday: 0 });
  });

  it('validates HH:mm time strings and date range bounds', () => {
    expect(parseLocalTime('09:30').formatted).toBe('09:30');
    expect(() => parseLocalTime('24:00')).toThrow();
    expect(() => parseLocalTime('9:00')).toThrow();
    expect(() => parseLocalTime('12:60')).toThrow();

    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    const bound = parseQueryRangeBound('2026-11-29', 'from', DEFAULT_CENTER_TIMEZONE);
    expect(bound.calendarDate).toBe('2026-11-29');
    expect(bound.utcInstant.toISOString()).toBe('2026-11-28T19:00:00.000Z');
  });
});
