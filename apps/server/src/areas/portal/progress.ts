// SPDX-License-Identifier: AGPL-3.0-only
import { forHousehold } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { portalAttendanceQuerySchema, portalAttendanceSchema, portalMemberProgressResponseSchema, portalRankHistorySchema,
  type PortalMemberProgress } from '@plaingym/shared/contracts';
import type { AttendanceQueries } from '../../core/interfaces/attendance.js';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { notFound } from '../../core/interfaces/common.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { attendanceActivity } from '../attendance/activity.js';
import { createAttendanceQueries } from '../attendance/attendance.js';
import type { RanksService } from '../ranks/ranks.service.js';
import { householdReader } from './household.js';

/** A year of daily visits fits in one read. */
const visitsPerRead = 1000;

export interface PortalProgressOptions {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold;
  /** The ranks service built over the runtime's criterion registry; unconfigured means unavailable. */
  ranks: () => RanksService | undefined;
  attendance?: () => AttendanceQueries | undefined;
}
/** Rank progress and attendance for a member this login may see; activity is read only through forHousehold. */
export function createPortalProgressService(options: PortalProgressOptions) {
  const households = options.households ?? createMemberHouseholdContext(), scope = options.householdScope ?? forHousehold;
  const fallback = createAttendanceQueries();
  const read = householdReader(scope);
  return {
    /** Programs the member holds a rank in or has attended, ranked ones first; see RanksService.memberProgress. */
    async progress(identity: PortalIdentity, memberId: string,
      { now, timezone, enabledModules = new Set() }: { now: Date; timezone: string; enabledModules?: ReadonlySet<string> }): Promise<PortalMemberProgress> {
      await households.requireMember(identity, memberId, 'progress.read');
      await households.requireMember(identity, memberId, 'attendance.read');
      const ranks = options.ranks() ?? (() => { throw new AppError('unavailable', 'Ranks are not configured'); })();
      const { member, history, attendedProgramIds, activity } = await read(identity, async queries => ({
        member: (await queries.member(memberId))[0], history: await queries.rankHistory(memberId),
        attendedProgramIds: await queries.attendedPrograms(memberId),
        // The rows the visit list pages, read whole for the range.
        activity: await attendanceActivity(async ({ since, until }) => {
          const times: Date[] = [];
          for (;;) {
            const { rows, total } = await queries.attendancePage({ memberId, since, until }, { limit: visitsPerRead, offset: times.length });
            times.push(...rows.map(row => row.occurredAt));
            if (!rows.length || times.length >= total) return times;
          }
        }, { now, timezone }),
      }));
      if (!member) notFound();
      const progress = await ranks.memberProgress(identity.gymId, { memberId, dateOfBirth: member.dateOfBirth, createdAt: member.createdAt,
        history, attendedProgramIds, attendanceScope: { kind: 'household', identity } }, enabledModules);
      // The gym's own program configuration, so a client can tell a gym without ranks from a member with none yet.
      const hasRankedPrograms = await ranks.hasRankedPrograms(identity.gymId);
      return portalMemberProgressResponseSchema.parse({ data: { ...progress, hasRankedPrograms, activity,
        // The ranks service returns the history in the order that chose each program's current rank.
        history: progress.history.map(row => portalRankHistorySchema.parse({
          id: row.id, memberId: row.memberId, programId: row.programId, rankId: row.rankId, rankSystemId: row.rankSystemId,
          subRank: row.subRank, promotedAt: row.promotedAt.toISOString(), certificateNumber: row.certificateNumber })) } }).data;
    },
    async attendance(identity: PortalIdentity, memberId: string, input: unknown) {
      const query = portalAttendanceQuerySchema.parse(input), queries = options.attendance?.() ?? fallback;
      await households.requireMember(identity, memberId, 'attendance.read');
      const page = await queries.history({ kind: 'household', identity }, { memberId,
        ...(query.programId ? { programId: query.programId } : {}), ...(query.tagId ? { tagId: query.tagId } : {}), ...(query.since ? { since: query.since } : {}) },
      { limit: query.limit, offset: query.offset });
      return { pagination: page.pagination, data: page.data.map(entry => portalAttendanceSchema.parse({ id: entry.id, memberId: entry.memberId,
        sessionId: entry.sessionId, sessionName: entry.sessionName ?? null, programId: entry.programId, programName: entry.programName ?? null, occurredAt: entry.occurredAt, source: entry.source })) };
    },
  };
}
export type PortalProgressService = ReturnType<typeof createPortalProgressService>;
