// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, or } from 'drizzle-orm';
import {
  attendances, auditEvents, classSessions, classSessionPrograms, classSessionTags, classTags,
  attendanceFilterPredicate, forGym, forHousehold, HouseholdAccessError, leads, members, programs, uuidv7, auditActor, writeAudit,
  type AttendanceRowFilter, type HouseholdAttendanceFilter, type Transaction,
} from '@plaingym/db';
import { AppError, canStaff, type Clock, type StaffRole } from '@plaingym/shared';
import {
  attendanceActivityQuerySchema, attendanceCredentialRefusal, attendanceListQuerySchema, attendanceSchema, attendanceSourceSchema, attendanceTotalsQuerySchema,
  idSchema, instantSchema, paginationSchema, recordAttendanceRequestSchema,
  type Attendance, type AttendanceActivity, type AttendanceActivityQuery, type AttendanceListQuery, type AttendanceSource, type AttendanceTotals,
  type AttendanceTotalsQuery, type Pagination, type RecordAttendanceRequest,
} from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator } from '../../core/language.js';
import type { AttendanceFilter, AttendanceQueries, AttendanceScope } from '../../core/interfaces/attendance.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { advanceLeadOnCheckIn, correctLeadAfterUndo } from '../leads/stages.js';
import { isLeadMember } from '../leads/eligibility.js';
import { memberWriteScope } from '../members/member-write.js';
import { drawCredits, hasActiveMembership, isPackHolder, lockMemberCredits, returnCredit } from '../billing/packs/ledger.js';
import { checkinRefusals, type CheckinShortfall } from '../credentials/checkin.js';
import { attendanceActivity } from './activity.js';

const t = createContextTranslator();
/** How far ahead of the server's clock a visit may be dated, for clock drift between devices; any past time is accepted. */
const maxFutureMs = 5 * 60_000;

type Row = typeof attendances.$inferSelect;
type Filter = { readonly [K in keyof AttendanceFilter]?: AttendanceFilter[K] | undefined }
  & { sessionId?: string | undefined; source?: AttendanceSource | undefined };
export interface AttendanceMutation {
  readonly gymId: string;
  readonly actor: { kind: 'user'; userId: string } | { kind: 'system' } | { kind: 'device'; deviceId: string };
  /** A staff user's roles: a credential refusal names only the types they may read. */
  readonly roles?: readonly StaffRole[];
}
/** Trusted callers assign the source; coach HTTP requests cannot impersonate a kiosk or import. */
export interface AttendanceOrigin { source: AttendanceSource; sourceKey?: string; }
export interface AttendanceOptions {
  scope?: typeof forGym; householdScope?: typeof forHousehold; clock?: Clock; settings?: GymSettingsAccessor;
}
function missing(): never { throw new AppError('not_found', 'Resource not found'); }
const present = (row: Row): Attendance => attendanceSchema.parse({
  id: row.id, memberId: row.memberId, sessionId: row.sessionId, programId: row.programId,
  occurredAt: row.occurredAt.toISOString(), source: row.source, createdAt: row.createdAt.toISOString(),
});

function validateFilter(filter: Filter) {
  for (const id of [filter.memberId, filter.programId, filter.tagId, filter.sessionId])
    if (id !== undefined) idSchema.parse(id);
  if (filter.source !== undefined) attendanceSourceSchema.parse(filter.source);
  if (filter.since !== undefined) instantSchema.parse(filter.since);
  if (filter.until !== undefined) instantSchema.parse(filter.until);
  if (filter.since && filter.until && Date.parse(filter.until) < Date.parse(filter.since))
    throw new AppError('invalid_request', 'Attendance range ends before it starts');
}
/** The filters gym and household reads share, so a household's totals match the gym's for the same members. */
function rowFilter(filter: Filter): AttendanceRowFilter {
  return { memberId: filter.memberId, programId: filter.programId, tagId: filter.tagId,
    since: filter.since ? new Date(filter.since) : undefined, until: filter.until ? new Date(filter.until) : undefined };
}
export function predicate(tx: Transaction, gymId: string, filter: Filter) {
  return and(attendanceFilterPredicate(tx, gymId, rowFilter(filter)),
    filter.sessionId ? eq(attendances.sessionId, filter.sessionId) : undefined,
    filter.source ? eq(attendances.source, filter.source) : undefined,
  );
}
async function requireReferences(tx: Transaction, gymId: string, filter: Filter) {
  if (filter.memberId && !(await tx.select({ id: members.id }).from(members)
    .where(and(eq(members.gymId, gymId), eq(members.id, filter.memberId))))[0]) missing();
  if (filter.sessionId && !(await tx.select({ id: classSessions.id }).from(classSessions)
    .where(and(eq(classSessions.gymId, gymId), eq(classSessions.id, filter.sessionId))))[0]) missing();
  if (filter.programId && !(await tx.select({ id: programs.id }).from(programs)
    .where(and(eq(programs.gymId, gymId), eq(programs.id, filter.programId))))[0]) missing();
  if (filter.tagId && !(await tx.select({ id: classTags.id }).from(classTags)
    .where(and(eq(classTags.gymId, gymId), eq(classTags.id, filter.tagId))))[0]) missing();
}
/** Only session metadata is read here, never household or attendance rows. */
async function sessionLinks(tx: Transaction, gymId: string, rows: readonly Row[]) {
  const ids = [...new Set(rows.flatMap((row) => row.sessionId ? [row.sessionId] : []))];
  const programLinks = ids.length ? await tx.select().from(classSessionPrograms)
    .where(and(eq(classSessionPrograms.gymId, gymId), inArray(classSessionPrograms.sessionId, ids))) : [];
  const tagLinks = ids.length ? await tx.select().from(classSessionTags)
    .where(and(eq(classSessionTags.gymId, gymId), inArray(classSessionTags.sessionId, ids))) : [];
  const bySession = new Map<string, { programs: Set<string>; tags: Set<string> }>();
  for (const id of ids) bySession.set(id, { programs: new Set(), tags: new Set() });
  for (const link of programLinks) bySession.get(link.sessionId)!.programs.add(link.programId);
  for (const link of tagLinks) bySession.get(link.sessionId)!.tags.add(link.tagId);
  return bySession;
}

export function createAttendanceService(options: AttendanceOptions = {}) {
  const scope = memberWriteScope(options.scope ?? forGym), householdScope = options.householdScope ?? forHousehold;
  const clock = options.clock ?? defaultClock, settings = options.settings ?? createGymSettingsAccessor({ scope });
  async function listInGym(gymId: string, filter: Filter, page: Pagination, requireResources: boolean) {
    validateFilter(filter);
    const { limit, offset } = paginationSchema.parse({ limit: page.limit, offset: page.offset });
    return scope(gymId, async (tx) => {
      if (requireResources) await requireReferences(tx, gymId, filter);
      const where = predicate(tx, gymId, filter);
      const rows = await tx.select().from(attendances).where(where)
        .orderBy(desc(attendances.occurredAt), asc(attendances.id)).limit(limit).offset(offset);
      const [total] = await tx.select({ value: count() }).from(attendances).where(where);
      return { data: rows.map(present), pagination: { limit, offset, total: total!.value } };
    });
  }
  /** Reloads the grant on every call. Only this scoped API may read household activity, never a gym grant. */
  async function householdRead<T>(identity: Extract<AttendanceScope, { kind: 'household' }>['identity'], filter: Filter,
    fn: (queries: Parameters<Parameters<typeof forHousehold>[1]>[0], activity: HouseholdAttendanceFilter) => Promise<T>) {
    validateFilter(filter);
    return householdScope({ kind: 'user', ...identity }, async (queries) => {
      if (filter.memberId && !(await queries.member(filter.memberId))[0]) missing();
      return fn(queries, rowFilter(filter));
    }).catch((error: unknown) => {
      if (error instanceof HouseholdAccessError && error.code === 'household_access_denied') missing();
      throw error;
    });
  }
  const queries: AttendanceQueries = {
    async countSince(context, filter) {
      if (context.kind === 'household') return householdRead(context.identity, filter, (queries, activity) => queries.attendanceCount(activity));
      validateFilter(filter);
      return scope(context.gymId, async (tx) => {
        const [total] = await tx.select({ value: count() }).from(attendances).where(predicate(tx, context.gymId, filter));
        return total!.value;
      });
    },
    async history(context, filter, page) {
      if (context.kind === 'gym') {
        const result = await listInGym(context.gymId, filter, page, false);
        return { ...result, data: result.data.map(({ id, memberId, sessionId, programId, occurredAt, source }) => ({
          id, memberId, sessionId, programId, occurredAt, source,
        })) };
      }
      const { limit, offset } = paginationSchema.parse({ limit: page.limit, offset: page.offset });
      const { rows, total } = await householdRead(context.identity, filter, (queries, activity) => queries.attendancePage(activity, { limit, offset }));
      return { data: rows.map(({ id, memberId, sessionId, sessionName, programId, programName, occurredAt, source }) => ({
        id, memberId, sessionId, sessionName, programId, programName, occurredAt: occurredAt.toISOString(), source: attendanceSourceSchema.parse(source),
      })), pagination: { limit, offset, total } };
    },
  };
  return {
    queries,
    async record(context: AttendanceMutation, input: RecordAttendanceRequest, origin: AttendanceOrigin = { source: 'coach' }) {
      const value = recordAttendanceRequestSchema.parse(input);
      if (value.occurredAt && new Date(value.occurredAt).getTime() > clock.now().getTime() + maxFutureMs)
        throw new AppError('invalid_request', 'A visit can\'t be recorded in the future', { occurredAt: ['future'] });
      attendanceSourceSchema.parse(origin.source);
      if (origin.sourceKey !== undefined && (origin.source !== 'import' || !origin.sourceKey.trim()))
        throw new AppError('invalid_request', 'Only imports accept a nonempty source key');
      // A live visit without a class counts once per member per gym-local day, so a second tap or a retry after a lost
      // response returns the first visit instead of recording (and charging a credit for) another.
      const withoutClass = !value.sessionId && origin.source !== 'import';
      const timezone = withoutClass ? (await settings.get(context.gymId)).timezone : undefined;
      return scope(context.gymId, async (tx) => {
        const gymId = context.gymId, now = clock.now();
        const replay = async (row: typeof attendances.$inferSelect) => {
          const data = present(row);
          if (origin.source !== 'coach') return data;
          const [audit] = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
            eq(auditEvents.action, 'attendance.recorded'), eq(auditEvents.targetId, row.id))).limit(1);
          const after = audit?.after;
          return { ...data, ...(after && typeof after === 'object' && 'needsCredits' in after && after.needsCredits === true ? { needsCredits: true } : {}) };
        };
        const [member] = await tx.select({ anonymizedAt: members.anonymizedAt, status: members.status, leadId: leads.id }).from(members)
          .leftJoin(leads, and(eq(leads.gymId, members.gymId), eq(leads.memberId, members.id)))
          .where(and(eq(members.gymId, gymId), eq(members.id, value.memberId))).for('update', { of: members });
        if (!member) missing();
        if (member.anonymizedAt !== null) throw new AppError('conflict', 'Member personal data has been erased');
        if (timezone) {
          // The member lock above serializes check-ins for this member, so the check and the insert can't race.
          const day = localDate(value.occurredAt ? new Date(value.occurredAt) : now, timezone);
          const [existing] = await tx.select().from(attendances).where(and(eq(attendances.gymId, gymId),
            eq(attendances.memberId, value.memberId), isNull(attendances.sessionId),
            inArray(attendances.source, ['kiosk', 'coach']),
            gte(attendances.occurredAt, localMidnight(day, timezone)),
            lt(attendances.occurredAt, localMidnight(addDays(day, 1), timezone)))).limit(1);
          if (existing) return replay(existing);
        }
        await requireReferences(tx, gymId, { ...(value.programId ? { programId: value.programId } : {}) });
        if (value.sessionId) {
          // Serialize with cancellation/deletion. Uniqueness, not elapsed time, deduplicates check-ins.
          const [session] = await tx.select().from(classSessions).where(and(
            eq(classSessions.gymId, gymId), eq(classSessions.id, value.sessionId),
          )).for('update');
          if (!session) missing();
          const [existing] = await tx.select().from(attendances).where(and(
            eq(attendances.gymId, gymId), eq(attendances.memberId, value.memberId), eq(attendances.sessionId, value.sessionId),
          ));
          if (existing) return replay(existing);
          if (session.status === 'cancelled') throw new AppError('conflict', 'Session is cancelled');
          // Staff checking a member into a class can't record a Cancelled member; the member lock above orders this
          // against a status change. A retry of a visit recorded earlier still replays it.
          if (origin.source === 'coach' && member.status === 'cancelled') throw new AppError('conflict', 'Member is cancelled');
        }
        // A member past a credential check-in requirement's grace period on the visit's day is checked in by staff only
        // with a reason, kept on the visit. The refusal names only the types the staff user may read.
        let overridden: readonly CheckinShortfall[] = [];
        if (origin.source === 'coach' && context.actor.kind === 'user') {
          overridden = await checkinRefusals(tx, { gymId, memberId: value.memberId, at: value.occurredAt ? new Date(value.occurredAt) : now });
          if (overridden.length && !value.overrideReason) {
            const restricted = canStaff(context.roles ?? [], 'credentials.restricted');
            throw new AppError('conflict', 'A credential this gym requires to check in is missing', { reason: [attendanceCredentialRefusal],
              types: overridden.filter(item => restricted || !item.restricted).map(item => item.typeName) });
          }
        }
        const [inserted] = await tx.insert(attendances).values({
          id: uuidv7(now.getTime()), gymId, memberId: value.memberId, sessionId: value.sessionId,
          programId: value.programId, occurredAt: value.occurredAt ? new Date(value.occurredAt) : now,
          source: origin.source, sourceKey: origin.sourceKey ?? null, createdAt: now,
          credentialOverrideReason: overridden.length ? value.overrideReason ?? null : null,
        }).onConflictDoNothing().returning();
        if (!inserted) {
          if (!value.sessionId && !origin.sourceKey) throw new AppError('conflict', 'Attendance already exists');
          const [existing] = await tx.select().from(attendances).where(and(eq(attendances.gymId, gymId), or(
            value.sessionId ? and(eq(attendances.sessionId, value.sessionId), eq(attendances.memberId, value.memberId)) : undefined,
            origin.sourceKey ? eq(attendances.sourceKey, origin.sourceKey) : undefined,
          )));
          if (!existing || existing.memberId !== value.memberId || existing.sessionId !== value.sessionId)
            throw new AppError('conflict', 'Attendance source key already used');
          return replay(existing);
        }
        let creditSpent = false, needsCredits = false;
        // A member who has never held credits has nothing to draw: one indexed probe skips the rest.
        if (origin.source !== 'import' && await isPackHolder(tx, value.memberId) && !await hasActiveMembership(tx, value.memberId)) {
          const draw = await drawCredits(tx, { gymId, memberId: value.memberId, credits: 1, now,
            kind: 'use', attendanceId: inserted.id });
          creditSpent = draw.outcome === 'drawn';
          needsCredits = !creditSpent;
          if (!creditSpent && origin.source === 'kiosk')
            throw new AppError('conflict', t('attendance/attendance:creditAssistance'));
        }
        const data = { ...present(inserted), ...(origin.source === 'coach' && needsCredits ? { needsCredits: true } : {}) };
        await writeAudit(tx, { gymId, createdAt: now, occurredAt: now, ...auditActor(context.actor),
          action: 'attendance.recorded', targetType: 'attendance', targetId: inserted.id,
          after: origin.source === 'import' ? data : { ...data, creditSpent } });
        // Only the request whose insert recorded the visit writes its override; one that replays a visit another request
        // recorded returned above, so the visit keeps exactly the override row of the request that made it. The row says
        // only that there was a reason: audit rows can't be changed, and the member's erasure clears the one on the visit.
        if (overridden.length) await writeAudit(tx, { gymId, createdAt: now, occurredAt: now, ...auditActor(context.actor),
          action: 'attendance.credential_override', targetType: 'attendance', targetId: inserted.id,
          after: { memberId: value.memberId, hasReason: true, typeIds: overridden.map(item => item.typeId) } });
        if (origin.source !== 'import' && (member.leadId || isLeadMember(member.status)))
          await advanceLeadOnCheckIn(tx, { gymId, memberId: value.memberId, actor: context.actor, now,
            occurredAt: inserted.occurredAt, memberStatus: member.status });
        return data;
      });
    },
    async undo(context: AttendanceMutation, id: string) {
      idSchema.parse(id);
      return scope(context.gymId, async (tx) => {
        const gymId = context.gymId, now = clock.now();
        const where = and(eq(attendances.gymId, gymId), eq(attendances.id, id));
        const [candidate] = await tx.select({ memberId: attendances.memberId }).from(attendances).where(where);
        if (!candidate) missing();
        // Match the record/ledger lock order. Re-read after the member lock for concurrent undos.
        await lockMemberCredits(tx, candidate.memberId);
        const [row] = await tx.select().from(attendances).where(where).for('update');
        if (!row) missing();
        if (row.source === 'import') throw new AppError('conflict', t('attendance/attendance:importUndoBlocked'));
        await tx.delete(attendances).where(where);
        await correctLeadAfterUndo(tx, { gymId, memberId: row.memberId, undoneAt: row.occurredAt, now, actor: context.actor });
        // A credit the visit spent goes back to its lot, unless the pack was refunded in full since.
        const creditReturned = await returnCredit(tx, { gymId, memberId: row.memberId, attendanceId: id, now });
        const { credentialOverrideReason, ...undone } = row;
        await writeAudit(tx, { gymId, createdAt: now, occurredAt: now, ...auditActor(context.actor),
          action: 'attendance.undone', targetType: 'attendance', targetId: id,
          before: { ...undone, hasCredentialOverrideReason: credentialOverrideReason !== null },
          ...(creditReturned === null ? {} : { after: { creditReturned } }) });
        return present(row);
      });
    },
    list(gymId: string, input: AttendanceListQuery) {
      const value = attendanceListQuerySchema.parse(input);
      return listInGym(gymId, value, value, true);
    },
    async totals(gymId: string, input: AttendanceTotalsQuery): Promise<AttendanceTotals> {
      const filter = attendanceTotalsQuerySchema.parse(input);
      return scope(gymId, async (tx) => {
        await requireReferences(tx, gymId, filter);
        const rows = await tx.select().from(attendances).where(predicate(tx, gymId, filter));
        const links = await sessionLinks(tx, gymId, rows);
        const byProgram = new Map<string, number>(), byTag = new Map<string, number>();
        for (const row of rows) {
          const session = row.sessionId ? links.get(row.sessionId) : undefined;
          const programIds = new Set(session?.programs);
          if (row.programId) programIds.add(row.programId);
          for (const id of programIds) byProgram.set(id, (byProgram.get(id) ?? 0) + 1);
          for (const id of session?.tags ?? []) byTag.set(id, (byTag.get(id) ?? 0) + 1);
        }
        // Visits without a class session; every visit still counts toward its programs and tags.
        const openMat = rows.filter((row) => row.sessionId === null).length;
        return { memberId: filter.memberId, total: rows.length, openMat,
          byProgram: [...byProgram].sort(([a], [b]) => a.localeCompare(b)).map(([programId, count]) => ({ programId, count })),
          byTag: [...byTag].sort(([a], [b]) => a.localeCompare(b)).map(([tagId, count]) => ({ tagId, count })) };
      });
    },
    /** A member's last twelve months by day, this week's count and their streak, from the visits the list shows. */
    async activity(gymId: string, input: AttendanceActivityQuery, timezone: string): Promise<AttendanceActivity> {
      const filter = attendanceActivityQuerySchema.parse(input);
      return scope(gymId, async (tx) => {
        await requireReferences(tx, gymId, filter);
        return attendanceActivity(async ({ since, until }) => (await tx.select({ at: attendances.occurredAt }).from(attendances)
          .where(attendanceFilterPredicate(tx, gymId, { ...filter, since, until }))).map((row) => row.at), { now: clock.now(), timezone });
      });
    },
  };
}
export function createAttendanceQueries(options: AttendanceOptions = {}): AttendanceQueries {
  return createAttendanceService(options).queries;
}
