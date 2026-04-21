import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * All day-boundary arithmetic lives here.
 * Never do ad-hoc date math outside this module (C10).
 */
@Injectable()
export class CalendarService {
  /** Count working days between startDate and endDate inclusive (simple calendar days for now). */
  countDays(startDate: string, endDate: string): number {
    const start = dayjs(startDate);
    const end = dayjs(endDate);
    if (end.isBefore(start)) return 0;
    return end.diff(start, 'day') + 1;
  }

  /** True if the given ISO date is strictly before today in the given timezone. */
  isDateInPast(dateStr: string, tz: string): boolean {
    const todayInTz = dayjs().tz(tz).format('YYYY-MM-DD');
    return dateStr < todayInTz;
  }

  /** True if startDate is before or on endDate. */
  isValidRange(startDate: string, endDate: string): boolean {
    return startDate <= endDate;
  }

  /** Earliest date that can be requested (today in the employee's timezone). */
  earliestAllowedDate(tz: string): string {
    return dayjs().tz(tz).format('YYYY-MM-DD');
  }

  /** Current ISO date string in the given timezone. */
  todayInTz(tz: string): string {
    return dayjs().tz(tz).format('YYYY-MM-DD');
  }

  nowIso(): string {
    return new Date().toISOString();
  }
}
