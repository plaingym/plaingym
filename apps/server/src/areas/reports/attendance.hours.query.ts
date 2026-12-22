// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed parameterized aggregate SQL over a gym-owned table; caller supplies one forGym transaction.
import { sql } from 'drizzle-orm';
import { attendances, type Transaction } from '@plaingym/db';
import { sqlInstant } from '@plaingym/shared/time';

export interface QuarterHourAggregate extends Record<string, unknown> {
  /** The gym's first check-in ever, in seconds since 1970, on every row; null for a gym with none. */
  firstVisit: number | null;
  /** The start of the quarter hour, in seconds since 1970; null on the one row of a range without check-ins. */
  start: number | null;
  checkIns: number | null;
  /** Those of `checkIns` that were imported and are stored exactly at the quarter hour's start. */
  importedAtStart: number | null;
}
/**
 * Check-ins from `since` up to but not including `until`, counted by quarter hour, with the gym's first check-in, in one
 * statement. Every time zone is a whole number of quarter hours from UTC, so each row falls in one local hour and the
 * query converts no time zone.
 */
export function attendanceByQuarterHour(tx: Transaction, gymId: string, since: string, until: string) {
  // eslint-disable-next-line database/system-tables -- One reviewed aggregate over a gym-owned table, filtered by gym_id.
  return tx.execute<QuarterHourAggregate>(sql`
    with visits as (
      select date_bin('15 minutes', occurred_at, timestamptz '2000-01-01 00:00:00+00') as start, occurred_at, source
      from ${attendances}
      where gym_id = ${gymId}::uuid and occurred_at >= ${sqlInstant(new Date(since))}::timestamptz
        and occurred_at < ${sqlInstant(new Date(until))}::timestamptz
    ), quarters as (
      select extract(epoch from start)::double precision as start, count(*)::integer as "checkIns",
        (count(*) filter (where source = 'import' and occurred_at = start))::integer as "importedAtStart"
      from visits
      group by visits.start
    )
    select (select extract(epoch from min(occurred_at))::double precision from ${attendances}
        where gym_id = ${gymId}::uuid) as "firstVisit",
      quarters.*
    from (select) as one
    left join quarters on true
  `);
}
