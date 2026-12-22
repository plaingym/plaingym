// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed parameterized aggregate SQL over a gym-owned table; caller supplies one forGym transaction.
import { sql } from 'drizzle-orm';
import { attendances, type Transaction } from '@plaingym/db';
import { sqlInstant } from '@plaingym/shared/time';

export interface QuarterHourAggregate extends Record<string, unknown> {
  /** The gym's first check-in ever, in seconds since 1970, on every row but the earlier imports; null for a gym with none. */
  firstVisit: number | null;
  /** The first check-in ever that can't be an imported date without a time, on the same rows; null for a gym with none. */
  firstSurelyTimed: number | null;
  /**
   * The start of the quarter hour, in seconds since 1970; null on the one row of a range without check-ins. On the rows
   * of the earlier imports, which have no `checkIns`, the instant of one.
   */
  start: number | null;
  checkIns: number | null;
  /** Those of `checkIns` that were imported and are stored exactly at the quarter hour's start. */
  importedAtStart: number | null;
}
/**
 * Check-ins from `since` up to but not including `until`, counted by quarter hour, with what it takes to find the gym's
 * first check-in with a time, in one statement. Every time zone is a whole number of quarter hours from UTC, so each row
 * falls in one local hour and the query converts no time zone. It can't tell a local midnight either: besides the first
 * check-in that is surely timed (made in the app, or imported off the quarter hour), it returns each distinct earlier
 * instant of an import on a quarter hour, for the caller to tell which of those are dates without a time.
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
    ), timed as (
      select min(occurred_at) as at
      from ${attendances}
      where gym_id = ${gymId}::uuid
        and (source <> 'import' or occurred_at <> date_bin('15 minutes', occurred_at, timestamptz '2000-01-01 00:00:00+00'))
    )
    select (select extract(epoch from min(occurred_at))::double precision from ${attendances}
        where gym_id = ${gymId}::uuid) as "firstVisit",
      (select extract(epoch from at)::double precision from timed) as "firstSurelyTimed",
      quarters.*
    from (select) as one
    left join quarters on true
    union all
    select distinct null::double precision, null::double precision, extract(epoch from occurred_at)::double precision,
      null::integer, null::integer
    from ${attendances}
    where gym_id = ${gymId}::uuid and source = 'import'
      and occurred_at = date_bin('15 minutes', occurred_at, timestamptz '2000-01-01 00:00:00+00')
      and occurred_at < coalesce((select at from timed), 'infinity')
  `);
}
