// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed parameterized aggregate SQL over gym-owned tables; caller supplies one forGym transaction.
import { sql } from 'drizzle-orm';
import { attendances, classSessionPrograms, classSessionTags, classTags, programs, type Transaction } from '@plaingym/db';
import type { AttendanceReportResponse, ReportBucket } from '@plaingym/shared/contracts';
import { sqlInstant } from '@plaingym/shared/time';

export interface AttendanceAggregate extends Record<string, unknown> {
  bucket: number; programId: string | null; programName: string | null; total: number; checkIns: number; uniqueMembers: number;
  /** The period's tag rows, on its total row only; null on program rows and on the total of a period without visits. */
  tags: AttendanceReportResponse['data']['buckets'][number]['tags'] | null;
}
/** A fixed single statement, no timezone conversions or per-bucket round trips. */
export function attendanceAggregate(tx: Transaction, gymId: string, buckets: readonly ReportBucket[]) {
  const boundaries = JSON.stringify(buckets.map((bucket, index) => ({ bucket: index,
    start: sqlInstant(new Date(bucket.startsAt)), end: sqlInstant(new Date(bucket.endsAt)) })));
  // eslint-disable-next-line database/system-tables -- The one reviewed aggregate statement; only gym-owned tables, all filtered by gym_id.
  return tx.execute<AttendanceAggregate>(sql`
    with boundaries as (
      select * from jsonb_to_recordset(${boundaries}::jsonb) as b(bucket integer, start timestamptz, "end" timestamptz)
    ), visits as materialized (
      select id, member_id, session_id, program_id,
        width_bucket(occurred_at, array(select start from boundaries order by bucket)) - 1 as bucket
      from ${attendances}
      where gym_id = ${gymId}::uuid and occurred_at >= ${sqlInstant(new Date(buckets[0]!.startsAt))}::timestamptz
        and occurred_at < ${sqlInstant(new Date(buckets.at(-1)!.endsAt))}::timestamptz
    ), bucket_visits as (
      select b.bucket, a.id, a.member_id, links.program_id, p.name as program_name
      from boundaries b
      left join visits a on a.bucket = b.bucket
      left join lateral (
        select a.program_id where a.program_id is not null
        union
        select sp.program_id from ${classSessionPrograms} sp where sp.gym_id = ${gymId}::uuid and sp.session_id = a.session_id
      ) links on true
      left join ${programs} p on p.gym_id = ${gymId}::uuid and p.id = links.program_id
    ), program_counts as (
      select bucket, program_id, program_name, grouping(program_id)::integer as total,
        count(distinct id)::integer as check_ins, count(distinct member_id)::integer as unique_members
      from bucket_visits
      group by grouping sets ((bucket, program_id, program_name), (bucket))
    ), tag_counts as (
      -- A session links a tag once, so a visit joins each of its tags once; no session or no tag leaves one null row.
      select v.bucket, st.tag_id, t.name as tag_name,
        count(*)::integer as check_ins, count(distinct v.member_id)::integer as unique_members
      from visits v
      left join ${classSessionTags} st on st.gym_id = ${gymId}::uuid and st.session_id = v.session_id
      left join ${classTags} t on t.gym_id = ${gymId}::uuid and t.id = st.tag_id
      group by v.bucket, st.tag_id, t.name
    ), bucket_tags as materialized (
      -- Materialized so the lookup below reads built lists; inlined, it would recount the visits once per period.
      select bucket, jsonb_agg(jsonb_build_object('tagId', tag_id, 'tagName', tag_name,
        'checkIns', check_ins, 'uniqueMembers', unique_members) order by tag_name, tag_id) as tags
      from tag_counts
      group by bucket
    )
    select p.bucket, p.program_id as "programId", p.program_name as "programName", p.total,
      p.check_ins as "checkIns", p.unique_members as "uniqueMembers",
      case when p.total = 1 then (select bt.tags from bucket_tags bt where bt.bucket = p.bucket) end as tags
    from program_counts p
    order by p.bucket, p.total desc, p.program_name, p.program_id
  `);
}
