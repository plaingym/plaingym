// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { gymTimezoneSchema, storedTimezoneSchema } from '@plaingym/shared/contracts';
import { addDays, completedYears, hasReachedAge, isCalendarDate, latestBirthDateForAge, localDate, localMidnight, localTime, monthStart, nextMonth, readableZone,
  sqlInstant, startOfWeek, timeZoneId, weekday, zonedInstant } from '@plaingym/shared/time';

describe('shared time conversions', () => {
  it.each([
    ['2024-01-31', '2024-01-01', '2024-02-01', '2023-12-01'],
    ['2024-02-29', '2024-02-01', '2024-03-01', '2024-01-01'],
    ['2026-12-31', '2026-12-01', '2027-01-01', '2026-11-01'],
  ])('steps whole months from %s', (date, first, next, previous) => {
    expect(monthStart(date)).toBe(first); expect(nextMonth(date)).toBe(next); expect(nextMonth(date, -1)).toBe(previous);
  });
  it.each([['2026-01-01', '2025-12-29'], ['2026-11-01', '2026-10-26'], ['2026-11-02', '2026-11-02']])('starts the Monday week containing %s', (date, monday) => {
    expect(startOfWeek(date)).toBe(monday);
  });
  it('uses local midnight across DST and a skipped midnight', () => {
    expect(localMidnight('2026-03-09', 'America/New_York').toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(localMidnight('2018-11-04', 'America/Sao_Paulo').toISOString()).toBe('2018-11-04T03:00:00.000Z');
  });
  it('serializes ordinary and expanded years for SQL without changing their instants', () => {
    expect(sqlInstant(new Date('2026-11-01T00:00:00Z'))).toBe('2026-11-01T00:00:00.000Z');
    expect(sqlInstant(new Date('+010000-01-01T00:00:00Z'))).toBe('10000-01-01T00:00:00.000Z');
  });
  it('names a zone in its canonical case without resolving links', () => {
    for (const [zone, id] of [['asia/kolkata', 'Asia/Kolkata'], ['EUROPE/KYIV', 'Europe/Kyiv'], ['us/pacific', 'US/Pacific'], ['utc', 'UTC']] as const)
      expect(timeZoneId(zone)).toBe(id);
    expect(() => timeZoneId('Mars/Olympus')).toThrow();
  });
  it('accepts only real calendar dates', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true);
    for (const value of ['2026-02-29', '2026-13-01', '2026-04-31', '2026-4-1', '2026-04-01T00:00', '']) expect(isCalendarDate(value)).toBe(false);
  });
  it('numbers weekdays as Date#getUTCDay does', () => {
    for (let day = 0; day < 7; day++) {
      const date = addDays('2026-10-18', day);
      expect(weekday(date)).toBe(new Date(date + 'T12:00:00Z').getUTCDay());
    }
  });
  it('reads the gym-local calendar date of an instant', () => {
    expect(localDate(new Date('2026-10-23T03:30:00Z'), 'America/Toronto')).toBe('2026-10-22');
    expect(localDate(new Date('2026-10-23T03:30:00Z'), 'Asia/Tokyo')).toBe('2026-10-23');
  });
  it.each([
    // Toronto's clocks jump from 02:00 to 03:00 on 8 March 2026: no instant reads between them.
    ['across a spring-forward gap', 'America/Toronto', '2026-03-08T06:59:59Z', '2026-03-08', '01:59:59'],
    ['across a spring-forward gap', 'America/Toronto', '2026-03-08T07:00:00Z', '2026-03-08', '03:00:00'],
    // Toronto reads 01:30 twice on 1 November 2026, an hour apart.
    ['in a fall-back repeat', 'America/Toronto', '2026-11-01T05:30:00Z', '2026-11-01', '01:30:00'],
    ['in a fall-back repeat', 'America/Toronto', '2026-11-01T06:30:00Z', '2026-11-01', '01:30:00'],
    ['in a half-hour offset zone', 'Asia/Kolkata', '2026-12-04T20:45:07Z', '2026-12-05', '02:15:07'],
    // Lord Howe Island moves its clocks by half an hour, from UTC+10:30 to UTC+11.
    ['in a half-hour offset zone', 'Australia/Lord_Howe', '2026-10-03T15:29:59Z', '2026-10-04', '01:59:59'],
    ['in a half-hour offset zone', 'Australia/Lord_Howe', '2026-10-03T15:30:00Z', '2026-10-04', '02:30:00'],
    ['at midnight', 'UTC', '2027-01-01T00:00:00Z', '2027-01-01', '00:00:00'],
    ['at midnight', 'America/Toronto', '2026-07-15T04:00:00Z', '2026-07-15', '00:00:00'],
    ['just before midnight, dropping the fraction', 'America/Toronto', '2026-07-15T03:59:59.999Z', '2026-07-14', '23:59:59'],
  ])('reads the gym-local date and time %s in %s at %s', (_, timezone, instant, date, time) => {
    expect(localTime(new Date(instant), timezone)).toEqual({ date, time });
  });
  it('reads the local time in a three-letter zone a stored gym may carry, and refuses an unknown one', () => {
    expect(localTime(new Date('2026-12-04T12:00:00Z'), 'IST')).toEqual({ date: '2026-12-04', time: '17:30:00' });
    expect(() => localTime(new Date('2026-12-04T12:00:00Z'), 'Mars/Olympus')).toThrow(RangeError);
  });
  it('agrees with the local calendar date', () => {
    for (const timezone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kathmandu'])
      for (let hour = 0; hour < 48; hour++) {
        const instant = new Date(Date.parse('2026-12-31T00:15:00Z') + hour * 3_600_000);
        expect(localTime(instant, timezone).date).toBe(localDate(instant, timezone));
      }
  });
  it('converts wall times, taking the earlier instant when clocks go back', () => {
    expect(zonedInstant('2026-07-14', '18:00', 'America/Toronto', { gap: 'skip' })?.toISOString()).toBe('2026-07-14T22:00:00.000Z');
    expect(zonedInstant('2026-01-14', '18:00', 'America/Toronto', { gap: 'skip' })?.toISOString()).toBe('2026-01-14T23:00:00.000Z');
    expect(zonedInstant('2026-11-01', '01:30', 'America/Toronto', { gap: 'shift' })?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('skips or shifts a time that clocks jump over', () => {
    expect(zonedInstant('2026-03-08', '02:30', 'America/Toronto', { gap: 'skip' })).toBeNull();
    expect(zonedInstant('2026-03-08', '02:30', 'America/Toronto', { gap: 'shift' })?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });
  it('rejects impossible dates and times instead of rolling them over', () => {
    expect(() => zonedInstant('2026-02-30', '10:00', 'UTC', { gap: 'skip' })).toThrow(RangeError);
    expect(() => zonedInstant('2026-02-10', '24:30', 'UTC', { gap: 'skip' })).toThrow(RangeError);
  });
});

describe('old three-letter zone names', () => {
  /** The names `Intl` reads and Temporal refuses, each with the zone `Intl` reads it as. */
  const refusedByTemporal = [
    ['ACT', 'Australia/Darwin'], ['AET', 'Australia/Sydney'], ['AGT', 'America/Argentina/Buenos_Aires'], ['ART', 'Africa/Cairo'],
    ['AST', 'America/Anchorage'], ['BET', 'America/Sao_Paulo'], ['BST', 'Asia/Dhaka'], ['CAT', 'Africa/Maputo'],
    ['CNT', 'America/St_Johns'], ['CST', 'America/Chicago'], ['CTT', 'Asia/Shanghai'], ['EAT', 'Africa/Nairobi'],
    ['ECT', 'Europe/Paris'], ['IET', 'America/Indiana/Indianapolis'], ['IST', 'Asia/Kolkata'], ['JST', 'Asia/Tokyo'],
    ['MIT', 'Pacific/Apia'], ['NET', 'Asia/Yerevan'], ['NST', 'Pacific/Auckland'], ['PLT', 'Asia/Karachi'],
    ['PNT', 'America/Phoenix'], ['PRT', 'America/Puerto_Rico'], ['PST', 'America/Los_Angeles'], ['SST', 'Pacific/Guadalcanal'],
    ['VST', 'Asia/Ho_Chi_Minh'],
  ] as const;
  /** The other short names a stored gym may carry, which Temporal reads itself. */
  const readByTemporal = ['CET', 'EET', 'EST', 'GB', 'GMT', 'HST', 'MET', 'MST', 'NZ', 'PRC', 'ROC', 'ROK', 'UCT', 'UTC', 'WET'];

  it.each(refusedByTemporal)('reads %s as %s in winter and summer', (name, zone) => {
    for (const date of ['2026-01-15', '2026-07-15']) {
      // Two days of hours, so some fall on each side of the zone's midnight.
      for (let hour = 0; hour < 48; hour++) {
        const instant = new Date(Date.parse(`${date}T00:15:00Z`) + hour * 3_600_000);
        expect(localDate(instant, name)).toBe(localDate(instant, zone));
        expect(localTime(instant, name)).toEqual(localTime(instant, zone));
        expect(localTime(instant, name).date).toBe(localDate(instant, name));
      }
      expect(localMidnight(date, name)).toEqual(localMidnight(date, zone));
      expect(localTime(localMidnight(date, name), name)).toEqual({ date, time: '00:00:00' });
      const evening = zonedInstant(date, '18:00', name, { gap: 'skip' })!;
      expect(evening).toEqual(zonedInstant(date, '18:00', zone, { gap: 'skip' }));
      expect(localTime(evening, name)).toEqual({ date, time: '18:00:00' });
    }
    expect(timeZoneId(name.toLowerCase())).toBe(zone);
    expect(localDate(new Date('2026-07-15T12:00:00Z'), name.toLowerCase())).toBe(localDate(new Date('2026-07-15T12:00:00Z'), zone));
  });
  it('reads a date in every zone Intl lists and every old short name a stored gym may carry', () => {
    const instant = new Date('2026-07-15T12:00:00Z');
    const names = [...Intl.supportedValuesOf('timeZone'), ...refusedByTemporal.map(([name]) => name), ...readByTemporal];
    for (const name of names) {
      expect(storedTimezoneSchema.safeParse(name).success, name).toBe(true);
      expect(() => localDate(instant, name), name).not.toThrow();
      expect(() => localMidnight('2026-07-15', name), name).not.toThrow();
      expect(localDate(instant, name), name).toBe(localTime(instant, name).date);
    }
  });
  it('still refuses them as a new timezone', () => {
    for (const [name] of refusedByTemporal)
      for (const value of [name, name.toLowerCase()]) expect(gymTimezoneSchema.safeParse(value).success, value).toBe(false);
  });
  it('names each as its zone, and leaves every other name as given', () => {
    for (const [name, zone] of refusedByTemporal)
      for (const value of [name, name.toLowerCase()]) expect(readableZone(value), value).toBe(zone);
    for (const name of [...Intl.supportedValuesOf('timeZone'), ...readByTemporal, 'asia/kolkata', 'Mars/Olympus'])
      expect(readableZone(name)).toBe(name);
  });
  it('reads them with an Intl that refuses them, as Firefox and Safari do', async () => {
    const Real = Intl.DateTimeFormat, refused = new Set<string>(refusedByTemporal.map(([name]) => name));
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      if (refused.has(options?.timeZone?.toUpperCase() ?? '')) throw new RangeError(`invalid time zone: ${options!.timeZone}`);
      return new Real(locales, options);
    } as typeof Intl.DateTimeFormat);
    try {
      expect(() => new Intl.DateTimeFormat('en', { timeZone: 'IST' })).toThrow(RangeError);
      // A fresh module, so no formatter an earlier test built answers for these names.
      vi.resetModules();
      const time = await import('@plaingym/shared/time');
      const instant = new Date('2026-07-15T20:00:00Z');
      for (const [name, zone] of refusedByTemporal)
        for (const value of [name, name.toLowerCase()]) {
          expect(time.localTime(instant, value), value).toEqual(time.localTime(instant, zone));
          expect(storedTimezoneSchema.safeParse(value).success, value).toBe(true);
        }
      expect(time.localTime(instant, 'IST')).toEqual({ date: '2026-07-16', time: '01:30:00' });
      expect(storedTimezoneSchema.safeParse('Mars/Olympus').success).toBe(false);
    } finally { vi.restoreAllMocks(); }
  });
});

describe('the age rule', () => {
  it.each([
    // The day before, the day of and the day after a birthday.
    ['2008-06-15', '2026-06-14', false], ['2008-06-15', '2026-06-15', true], ['2008-06-15', '2026-06-16', true],
    // Born on 29 February, in a year without that day: the age is reached on 1 March.
    ['2008-02-29', '2026-02-28', false], ['2008-02-29', '2026-03-01', true], ['2008-02-29', '2026-03-02', true],
    // The last day of December and the first of January.
    ['2008-12-31', '2026-12-30', false], ['2008-12-31', '2026-12-31', true], ['2008-12-31', '2027-01-01', true],
    ['2009-01-01', '2026-12-31', false], ['2009-01-01', '2027-01-01', true], ['2009-01-01', '2027-01-02', true],
  ])('someone born on %s has reached 18 on %s: %s', (birthDate, date, reached) => {
    expect(hasReachedAge(birthDate, 18, date)).toBe(reached);
  });
  it('reaches an age on 29 February itself for someone born that day, in a leap year', () => {
    expect(hasReachedAge('2008-02-29', 20, '2028-02-28')).toBe(false);
    expect(hasReachedAge('2008-02-29', 20, '2028-02-29')).toBe(true);
    expect(hasReachedAge('2008-02-29', 20, '2028-03-01')).toBe(true);
  });
  it('refuses a birth date that is not a calendar date', () => {
    for (const birthDate of ['2008-6-15', '2007-02-29', '2008-06-15T00:00:00Z', '']) {
      expect(() => hasReachedAge(birthDate, 18, '2026-06-15')).toThrow(RangeError);
      expect(() => completedYears(birthDate, '2026-06-15')).toThrow(RangeError);
    }
  });
  it.each([
    ['2008-06-15', '2026-06-14', 17], ['2008-06-15', '2026-06-15', 18], ['2008-02-29', '2026-02-28', 17],
    ['2008-02-29', '2026-03-01', 18], ['2026-01-01', '2026-06-15', 0], ['2026-06-16', '2026-06-15', 0],
    ['2030-01-01', '2026-06-15', 0], ['0012-05-05', '2026-06-15', 2014],
  ])('someone born on %s has completed on %s: %i years', (birthDate, date, years) => {
    expect(completedYears(birthDate, date)).toBe(years);
  });
  it.each([
    [18, '2026-12-02', '2008-12-02'], [18, '2027-01-01', '2009-01-01'], [18, '2028-02-29', '2010-02-28'],
    [20, '2028-02-29', '2008-02-29'], [18, '2034-02-28', '2016-02-28'],
  ])('the latest birth date for %i years on %s is %s', (years, date, latest) => {
    expect(latestBirthDateForAge(years, date)).toBe(latest);
  });
  it('answers the same in both forms on every day of four years', () => {
    // Completed years counted from the calendar fields, as the answer both forms must give.
    const completed = (birthDate: string, date: string) =>
      Number(date.slice(0, 4)) - Number(birthDate.slice(0, 4)) - Number(date.slice(5) < birthDate.slice(5));
    const differences: string[] = [];
    let days = 0;
    for (let date = '2027-01-01'; date <= '2030-12-31'; date = addDays(date, 1), days++) {
      // 16 years before 29 February 2028 is a leap year; 18 years before it isn't.
      for (const years of [16, 18]) {
        const latest = latestBirthDateForAge(years, date);
        // The birth dates around the latest one, where the answer changes.
        for (let offset = -3; offset <= 3; offset++) {
          const birthDate = addDays(latest, offset), expected = completed(birthDate, date) >= years;
          if (hasReachedAge(birthDate, years, date) !== expected || (birthDate <= latest) !== expected
            || completedYears(birthDate, date) !== completed(birthDate, date))
            differences.push(`${birthDate} ${years} on ${date}`);
        }
      }
    }
    expect(days).toBe(1461);
    expect(differences).toEqual([]);
  });
});
