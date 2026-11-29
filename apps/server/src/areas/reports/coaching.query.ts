// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed parameterized aggregate SQL over gym-owned tables; caller supplies one forGym transaction.
import { sql } from 'drizzle-orm';
import { classCoverRequests, classSessions, staffProfiles, type Transaction } from '@plaingym/db';
import type { ReportBucket } from '@plaingym/shared/contracts';
import { sqlInstant } from '@plaingym/shared/time';

export interface CoachingAggregate extends Record<string, unknown> {
  staffProfileId: string; name: string; bucket: number | null; taught: number; covered: number;
}
/** `own` counts only the profile whose login is `userId`; with no such profile the answer is empty. */
export type CoachingViewer = { scope: 'all' } | { scope: 'own'; userId: string | null };

/**
 * One fixed statement: a row per coach and bucket with classes, plus a `bucket: null` row for a listed coach without
 * any (only the viewer's own profile under `own`). Coaches come ordered by display name, then ID.
 */
export function coachingAggregate(tx: Transaction, gymId: string, buckets: readonly ReportBucket[], now: Date, viewer: CoachingViewer) {
  const starts = buckets.map(bucket => sqlInstant(new Date(bucket.startsAt)));
  const own = viewer.scope === 'own', userId = viewer.scope === 'own' ? viewer.userId : null;
  // One array literal, so the statement keeps the same parameters for any number of months (ISO instants hold no commas).
  const startArray = '{' + starts.join(',') + '}';
  // eslint-disable-next-line database/system-tables -- The one reviewed aggregate statement; only gym-owned tables, all filtered by gym_id.
  return tx.execute<CoachingAggregate>(sql`
    with viewer as (
      select p.id from ${staffProfiles} p where p.gym_id = ${gymId}::uuid and ${own}::boolean and p.user_id = ${userId}::uuid
    ), counted as materialized (
      select s.id, s.coach_id, width_bucket(s.starts_at, ${startArray}::timestamptz[]) - 1 as bucket,
        exists (select 1 from ${classCoverRequests} r where r.gym_id = ${gymId}::uuid and r.session_id = s.id
          and r.status = 'covered' and r.covered_by = s.coach_id) as covered
      from ${classSessions} s
      where s.gym_id = ${gymId}::uuid and s.status = 'scheduled' and s.kind = 'class' and s.coach_id is not null
        and s.starts_at >= ${starts[0]!}::timestamptz
        and s.starts_at < ${sqlInstant(new Date(buckets.at(-1)!.endsAt))}::timestamptz
        and s.starts_at < ${sqlInstant(now)}::timestamptz
        and (not ${own}::boolean or s.coach_id in (select id from viewer))
    ), listed as (
      select p.id, p.display_name from ${staffProfiles} p
      where p.gym_id = ${gymId}::uuid
        and (p.id in (select id from viewer) or (not ${own}::boolean and p.id in (select coach_id from counted)))
    )
    select l.id as "staffProfileId", l.display_name as name, k.bucket,
      count(k.id)::integer as taught, (count(k.id) filter (where k.covered))::integer as covered
    from listed l left join counted k on k.coach_id = l.id
    group by l.id, l.display_name, k.bucket
    order by l.display_name, l.id, k.bucket
  `);
}
