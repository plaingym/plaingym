// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { cronOccurrences, occurrenceKey } from './cron.js';

describe('cron occurrence keys', () => {
  // The keys of occurrences already queued are stored, so these texts must stay as they are.
  it.each([
    ['2026-12-04T08:05:59.999Z', 'UTC', '2026-12-04, 08:05'],
    ['2027-01-01T05:00:00Z', 'America/Toronto', '2027-01-01, 00:00'],
    ['2026-03-08T07:00:00Z', 'America/Toronto', '2026-03-08, 03:00'],
    ['2026-11-01T05:30:00Z', 'America/Toronto', '2026-11-01, 01:30'],
    ['2026-11-01T06:30:00Z', 'America/Toronto', '2026-11-01, 01:30'],
    ['2026-12-04T20:45:00Z', 'Asia/Kolkata', '2026-12-05, 02:15'],
  ])('names the wall-clock minute of %s in %s', (instant, timezone, key) => {
    expect(occurrenceKey(new Date(instant), timezone)).toBe(key);
  });
  it('schedules and keys a gym stored with a three-letter zone', () => {
    const occurrences = [...cronOccurrences('0 9 * * *', 'IST', new Date('2026-12-04T00:00:00Z'), new Date('2026-12-05T00:00:00Z'))];
    expect(occurrences.map((at) => at.toISOString())).toEqual(['2026-12-04T03:30:00.000Z']);
    expect(occurrences.map((at) => occurrenceKey(at, 'IST'))).toEqual(['2026-12-04, 09:00']);
  });
});
