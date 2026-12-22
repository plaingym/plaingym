// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed parameterized aggregate SQL over a gym-owned table; caller supplies one forGym transaction.
import { sql } from 'drizzle-orm';
import { attendances, type Transaction } from '@plaingym/db';
import { sqlInstant } from '@plaingym/shared/time';

export interface QuarterHourAggregate extends Record<string, unknown> {
  /** The start of the quarter hour, in seconds since 1970. */
  start: number; checkIns: number;
}
/**
 * Check-ins from `since` up to but not including `until`, counted by quarter hour in one statement. Every time zone is a
 * whole number of quarter hours from UTC, so each row falls in one local hour and the query converts no time zone.
 */
export function attendanceByQuarterHour(tx: Transaction, gymId: string, since: string, until: string) {
  // eslint-disable-next-line database/system-tables -- One reviewed aggregate over a gym-owned table, filtered by gym_id.
  return tx.execute<QuarterHourAggregate>(sql`
    select extract(epoch from date_bin('15 minutes', occurred_at, timestamptz '2000-01-01 00:00:00+00'))::double precision as start,
      count(*)::integer as "checkIns"
    from ${attendances}
    where gym_id = ${gymId}::uuid and occurred_at >= ${sqlInstant(new Date(since))}::timestamptz
      and occurred_at < ${sqlInstant(new Date(until))}::timestamptz
    group by 1
  `);
}
