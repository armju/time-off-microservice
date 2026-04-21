/**
 * C10 — Clock, date, and timezone handling.
 * All day arithmetic must be correct per-location timezone.
 */

import { CalendarService } from './calendar.service';

describe('C10 — CalendarService', () => {
  let service: CalendarService;

  beforeEach(() => {
    service = new CalendarService();
  });

  describe('countDays', () => {
    it('counts a single day as 1', () => {
      expect(service.countDays('2026-06-01', '2026-06-01')).toBe(1);
    });

    it('counts a work week as 5', () => {
      expect(service.countDays('2026-06-01', '2026-06-05')).toBe(5);
    });

    it('returns 0 when end is before start', () => {
      expect(service.countDays('2026-06-05', '2026-06-01')).toBe(0);
    });
  });

  describe('isValidRange', () => {
    it('accepts equal start and end', () => {
      expect(service.isValidRange('2026-06-01', '2026-06-01')).toBe(true);
    });

    it('accepts start < end', () => {
      expect(service.isValidRange('2026-06-01', '2026-06-10')).toBe(true);
    });

    it('rejects start > end', () => {
      expect(service.isValidRange('2026-06-10', '2026-06-01')).toBe(false);
    });
  });

  describe('C10 — timezone-aware past date detection', () => {
    it('considers a far-future date not in the past in any timezone', () => {
      // 2099-01-01 is definitely not in the past
      expect(service.isDateInPast('2099-01-01', 'America/New_York')).toBe(false);
      expect(service.isDateInPast('2099-01-01', 'Asia/Tokyo')).toBe(false);
    });

    it('considers 2020-01-01 in the past in any timezone', () => {
      expect(service.isDateInPast('2020-01-01', 'America/New_York')).toBe(true);
      expect(service.isDateInPast('2020-01-01', 'Asia/Tokyo')).toBe(true);
    });
  });

  describe('earliestAllowedDate', () => {
    it('returns a valid ISO date string', () => {
      const date = service.earliestAllowedDate('UTC');
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });
});
