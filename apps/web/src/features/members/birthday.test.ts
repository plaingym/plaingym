// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { localDate } from '@plaingym/shared/time';
import { birthdayAge, memberAge } from './birthday.js';

describe('member age and birthday', () => {
  it('counts completed years on the gym\'s date, across the gym\'s midnight', () => {
    // 05:59 UTC on 13 December is still 12 December in Chicago; at 06:00 it is the 13th.
    const before = localDate(new Date('2026-12-13T05:59:00Z'), 'America/Chicago'), after = localDate(new Date('2026-12-13T06:00:00Z'), 'America/Chicago');
    expect([before, after]).toEqual(['2026-12-12', '2026-12-13']);
    expect(memberAge('1990-12-13', before)).toBe(35);
    expect(memberAge('1990-12-13', after)).toBe(36);
    expect(birthdayAge('1990-12-13', before)).toBeNull();
    expect(birthdayAge('1990-12-13', after)).toBe(36);
  });
  it('marks a 29 February birthday on 28 February in a year without that day; the age follows the rank criteria\'s rule', () => {
    expect(birthdayAge('2004-02-29', '2027-02-28')).toBe(23);
    expect(memberAge('2004-02-29', '2027-02-28')).toBe(22);
    expect(memberAge('2004-02-29', '2027-03-01')).toBe(23);
    expect(birthdayAge('2004-02-29', '2028-02-28')).toBeNull();
    expect(birthdayAge('2004-02-29', '2028-02-29')).toBe(24);
    expect(birthdayAge('2004-02-28', '2028-02-29')).toBeNull();
  });
  it('shows nothing without a usable birth date, for one after today or on the day of birth itself', () => {
    expect(memberAge(null, '2026-12-12')).toBeNull();
    expect(memberAge('', '2026-12-12')).toBeNull();
    expect(memberAge('2026-02-30', '2026-12-12')).toBeNull();
    expect(memberAge('2027-01-01', '2026-12-12')).toBeNull();
    expect(memberAge('2026-12-12', '2026-12-12')).toBe(0);
    expect(birthdayAge('2026-12-12', '2026-12-12')).toBeNull();
    expect(birthdayAge(undefined, '2026-12-12')).toBeNull();
  });
});
