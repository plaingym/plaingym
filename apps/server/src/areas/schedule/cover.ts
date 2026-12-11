// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gt, inArray, lte } from 'drizzle-orm';
import { forGym, auditEvents, classCoverRequests, classSessions, classSessionTags, staffProfiles, staffRoles, revisionGuard, assertRevised, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { classCoverRequestSchema, coverRequestActionSchema, coverSessionRequestSchema, requestCoverRequestSchema,
  type ClassCoverRequest, type ClassSession, type CoverRequestAction, type CoverSessionRequest, type RequestCoverRequest } from '@plaingym/shared/contracts';
import { assertCoachCredentials, classDay } from '../credentials/requirements.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createContextTranslator } from '../../core/language.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { coverNotice, coverNoticeSentAction, type CoverNotice } from './cover.notices.js';
import messages from '../../../../../locales/en/schedule/cover.json' with { type: 'json' };

const t = createContextTranslator({ 'schedule/cover': messages });
type SessionRow = typeof classSessions.$inferSelect;
type CoverRow = typeof classCoverRequests.$inferSelect;
/** The schedule's audit helper: `schedule.<action>` on the session. */
export type ScheduleAudit = (tx: Transaction, context: MutationContext, action: string, id: string, before: unknown, after: unknown) => Promise<void>;
export interface CoverDependencies {
  scope: typeof forGym; clock: Clock; audit: ScheduleAudit;
  /** The session's stored fields, as every session audit records them. */
  snapshot: (tx: Transaction, row: SessionRow) => Promise<unknown>;
  /** The session's response, carrying its open cover request. */
  respond: (tx: Transaction, gymId: string, row: SessionRow) => Promise<ClassSession>;
  /** The request and cover emails' job; the configured one by default. */
  notice?: Pick<CoverNotice, 'enqueue'>;
  /** The gym's time zone, read before a transaction opens: taking cover judges the class's credential requirements on its day. */
  timezone: (gymId: string) => Promise<string>;
}

function missing(): never { throw new AppError('not_found', 'Schedule record not found'); }
function refuse(key: keyof typeof messages, reason: string): never {
  throw new AppError('conflict', t(`schedule/cover:${key}`), { reason: [reason] });
}

/**
 * The open cover requests of these sessions, by session ID, read with one query. A session that has started by `now`
 * answers none: nobody can cover it any more. The nightly run (`closeStarted`) withdraws its request.
 */
export async function openCoverRequests(tx: Transaction, sessionIds: readonly string[], now: Date): Promise<Map<string, ClassCoverRequest>> {
  if (!sessionIds.length) return new Map();
  const rows = await tx.select({ id: classCoverRequests.id, sessionId: classCoverRequests.sessionId, note: classCoverRequests.note,
    createdAt: classCoverRequests.createdAt, requestedBy: staffProfiles.id, name: staffProfiles.displayName })
    .from(classCoverRequests).innerJoin(staffProfiles, eq(staffProfiles.id, classCoverRequests.requestedBy))
    .innerJoin(classSessions, and(eq(classSessions.gymId, classCoverRequests.gymId), eq(classSessions.id, classCoverRequests.sessionId)))
    .where(and(inArray(classCoverRequests.sessionId, [...sessionIds]), eq(classCoverRequests.status, 'open'), gt(classSessions.startsAt, now)));
  return new Map(rows.map(row => [row.sessionId, classCoverRequestSchema.parse({ id: row.id, note: row.note,
    requestedBy: { id: row.requestedBy, name: row.name }, createdAt: row.createdAt.toISOString() })]));
}
export async function openCoverRequest(tx: Transaction, sessionId: string, now: Date): Promise<ClassCoverRequest | null> {
  return (await openCoverRequests(tx, [sessionId], now)).get(sessionId) ?? null;
}

/** The actor's stored roles in this gym and their staff profile; a system actor, or a login without a profile, has none. */
async function actorOf(tx: Transaction, context: MutationContext) {
  if (context.actor.kind !== 'user') return { manager: false, coach: false, profileId: null };
  const { userId } = context.actor;
  const roles = (await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, userId))).map(row => row.role);
  const [profile] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.userId, userId));
  return { manager: roles.includes('owner') || roles.includes('admin'), coach: roles.includes('coach'), profileId: profile?.id ?? null };
}

/**
 * Cover requests: a session's coach (or an owner or admin) asks for someone to take the class, and any other staff
 * member with a profile takes it, becoming its coach. Every change locks the session row first, as bookings do.
 */
export function createCoverService(deps: CoverDependencies) {
  const { scope, clock, audit } = deps;
  const notify = (transaction: JobTransaction, requestId: string, kind: 'requested' | 'covered') =>
    (deps.notice ?? coverNotice()).enqueue(transaction, { requestId, kind });
  const lockSession = async (tx: Transaction, id: string) => {
    const [row] = await tx.select().from(classSessions).where(eq(classSessions.id, id)).for('update');
    return row ?? missing();
  };
  const requestOf = async (tx: Transaction, sessionId: string, requestId: string) => {
    const [request] = await tx.select().from(classCoverRequests)
      .where(and(eq(classCoverRequests.id, requestId), eq(classCoverRequests.sessionId, sessionId)));
    return request ?? missing();
  };
  const assertUpcoming = (row: SessionRow) => {
    if (row.status === 'cancelled') refuse('sessionCancelled', 'session_cancelled');
    if (row.startsAt <= clock.now()) refuse('sessionStarted', 'session_started');
  };
  /** Closes the request as covered by `coveredBy`, in the caller's transaction, with the requesting coach's email. */
  const markCovered = async (transaction: JobTransaction, context: MutationContext, request: Pick<CoverRow, 'id' | 'sessionId'>, coveredBy: string, by: 'cover' | 'swap') => {
    const { tx } = transaction;
    await tx.update(classCoverRequests).set({ status: 'covered', coveredBy, resolvedAt: clock.now() })
      .where(and(eq(classCoverRequests.id, request.id), eq(classCoverRequests.status, 'open')));
    await audit(tx, context, 'cover.covered', request.sessionId, null, { requestId: request.id, coveredBy, by });
    await notify(transaction, request.id, 'covered');
  };
  const openRow = async (tx: Transaction, sessionId: string) => {
    const [request] = await tx.select().from(classCoverRequests)
      .where(and(eq(classCoverRequests.sessionId, sessionId), eq(classCoverRequests.status, 'open')));
    return request;
  };
  /** The newest request the class's coach covered whose cover email hasn't gone (no `notice_sent` audit on the session names it with `kind: 'covered'`); read under the session lock. */
  const unsentCover = async (transaction: JobTransaction, row: SessionRow) => {
    const { tx } = transaction;
    if (row.coachId === null) return undefined;
    const [covered] = await tx.select().from(classCoverRequests).where(and(eq(classCoverRequests.sessionId, row.id),
      eq(classCoverRequests.status, 'covered'), eq(classCoverRequests.coveredBy, row.coachId)))
      .orderBy(desc(classCoverRequests.createdAt), desc(classCoverRequests.id)).limit(1);
    if (!covered) return undefined;
    const sent = await tx.select({ after: auditEvents.after }).from(auditEvents)
      .where(and(eq(auditEvents.gymId, transaction.gymId), eq(auditEvents.action, coverNoticeSentAction), eq(auditEvents.targetId, row.id)));
    if (sent.some(({ after }) => {
      const value = after as { requestId?: unknown; kind?: unknown } | null;
      return value?.requestId === covered.id && value.kind === 'covered';
    })) return undefined;
    return covered;
  };
  return {
    async requestCover(context: MutationContext, sessionId: string, input: RequestCoverRequest) {
      const value = requestCoverRequestSchema.parse(input), note = value.note?.trim() || null;
      return withJobTransaction(scope, context.gymId, async transaction => {
        const { tx } = transaction, row = await lockSession(tx, sessionId), actor = await actorOf(tx, context);
        if (!actor.manager && !(actor.coach && actor.profileId !== null && actor.profileId === row.coachId))
          throw new AppError('forbidden', t('schedule/cover:requestForbidden'));
        assertUpcoming(row);
        if (row.coachId === null) refuse('noCoach', 'no_coach');
        if (await openRow(tx, sessionId)) refuse('alreadyRequested', 'cover_already_requested');
        const [request] = await tx.insert(classCoverRequests).values({ gymId: context.gymId, sessionId, requestedBy: row.coachId, note,
          createdAt: clock.now() }).returning();
        await audit(tx, context, 'cover.requested', sessionId, null, { requestId: request!.id, requestedBy: row.coachId, note });
        await notify(transaction, request!.id, 'requested');
        return deps.respond(tx, context.gymId, row);
      });
    },
    async withdrawCover(context: MutationContext, sessionId: string, input: CoverRequestAction) {
      const { requestId } = coverRequestActionSchema.parse(input);
      return scope(context.gymId, async tx => {
        const row = await lockSession(tx, sessionId), request = await requestOf(tx, sessionId, requestId);
        const actor = await actorOf(tx, context);
        if (!actor.manager && actor.profileId !== request.requestedBy) throw new AppError('forbidden', t('schedule/cover:withdrawForbidden'));
        if (request.status !== 'open') refuse('notOpen', 'cover_not_open');
        await tx.update(classCoverRequests).set({ status: 'withdrawn', resolvedAt: clock.now() }).where(eq(classCoverRequests.id, requestId));
        await audit(tx, context, 'cover.withdrawn', sessionId, null, { requestId, reason: 'withdrawn' });
        return deps.respond(tx, context.gymId, row);
      });
    },
    async coverSession(context: MutationContext, sessionId: string, input: CoverSessionRequest) {
      const { requestId, overrideReason } = coverSessionRequestSchema.parse(input), timezone = await deps.timezone(context.gymId);
      return withJobTransaction(scope, context.gymId, async transaction => {
        const { tx } = transaction, row = await lockSession(tx, sessionId), request = await requestOf(tx, sessionId, requestId);
        if (request.status !== 'open') refuse('notOpen', 'cover_not_open');
        assertUpcoming(row);
        const { profileId } = await actorOf(tx, context);
        if (profileId === null) refuse('noStaffProfile', 'no_staff_profile');
        if (profileId === request.requestedBy) refuse('ownRequest', 'own_request');
        // A coach who doesn't meet the class's credential requirements on its day can't take it without a reason.
        const tagIds = (await tx.select({ tagId: classSessionTags.tagId }).from(classSessionTags).where(eq(classSessionTags.sessionId, sessionId)))
          .map(tag => tag.tagId);
        await assertCoachCredentials(tx, context, { coachId: profileId, tagIds, day: classDay(row.startsAt, timezone), overrideReason,
          now: clock.now(), target: { type: 'session', id: sessionId } });
        // The locked row's own revision: a cover names the request, never a revision.
        const guard = revisionGuard(classSessions.revision, row.revision);
        const afterRow = assertRevised(await tx.update(classSessions).set({ coachId: profileId, revision: guard.next })
          .where(and(eq(classSessions.id, sessionId), guard.matches)).returning());
        await audit(tx, context, 'session.coach', sessionId, await deps.snapshot(tx, row), await deps.snapshot(tx, afterRow));
        await markCovered(transaction, context, request, profileId, 'cover');
        return deps.respond(tx, context.gymId, afterRow);
      });
    },
    /**
     * After a swap or a full update under the session lock: a coach change to a profile other than the requesting
     * coach's closes the open request as covered by the new coach, and queues the requesting coach's email. A change to
     * no coach, or back to the requester, leaves it. A change to a coach who covered an earlier request of the session,
     * when that request's cover email hasn't gone, queues it again (job key `…:swapped:<revision>`). The job sends
     * nothing once the class has started.
     */
    async afterCoachChange(transaction: JobTransaction, context: MutationContext, before: SessionRow, after: SessionRow) {
      if (after.coachId === null || after.coachId === before.coachId) return;
      const request = await openRow(transaction.tx, after.id);
      if (request && request.requestedBy !== after.coachId) {
        await markCovered(transaction, context, request, after.coachId, 'swap');
        return;
      }
      // Back with a coach who covered an earlier request whose email a change away skipped: queue it again, once per change.
      const covered = await unsentCover(transaction, after);
      if (covered) await (deps.notice ?? coverNotice()).enqueue(transaction, { requestId: covered.id, kind: 'covered' }, { swap: after.revision });
    },
    /** A cancellation, under the session lock, withdraws the session's open request; a restore doesn't reopen it. */
    async afterCancel(tx: Transaction, context: MutationContext, sessionId: string) {
      const request = await openRow(tx, sessionId);
      if (!request) return;
      await tx.update(classCoverRequests).set({ status: 'withdrawn', resolvedAt: clock.now() }).where(eq(classCoverRequests.id, request.id));
      await audit(tx, context, 'cover.withdrawn', sessionId, null, { requestId: request.id, reason: 'session_cancelled' });
    },
    /**
     * The nightly run withdraws each request nobody took before its class started, answering how many it closed. Each
     * closes under its session's lock, as every cover change does, so a withdrawal or a cover at the same time either
     * committed first or waits.
     */
    async closeStarted(gymId: string, now: Date): Promise<number> {
      const rows = await scope(gymId, tx => tx.select({ id: classCoverRequests.id, sessionId: classCoverRequests.sessionId })
        .from(classCoverRequests)
        .innerJoin(classSessions, and(eq(classSessions.gymId, classCoverRequests.gymId), eq(classSessions.id, classCoverRequests.sessionId)))
        .where(and(eq(classCoverRequests.status, 'open'), lte(classSessions.startsAt, now))).orderBy(asc(classCoverRequests.id)));
      let closed = 0;
      for (const row of rows) closed += await scope(gymId, async tx => {
        const [session] = await tx.select({ startsAt: classSessions.startsAt }).from(classSessions)
          .where(eq(classSessions.id, row.sessionId)).for('update');
        if (!session || session.startsAt > now) return 0;
        const done = await tx.update(classCoverRequests).set({ status: 'withdrawn', resolvedAt: now })
          .where(and(eq(classCoverRequests.id, row.id), eq(classCoverRequests.status, 'open'))).returning({ id: classCoverRequests.id });
        if (!done.length) return 0;
        await audit(tx, { gymId, actor: { kind: 'system' } }, 'cover.withdrawn', row.sessionId, null, { requestId: row.id, reason: 'session_started' });
        return 1;
      });
      return closed;
    },
    /**
     * A restore, under the session lock, queues again the cover email of the newest request the restored class's coach
     * covered, when that email hasn't gone (a cancellation skips it). A later request of another status, such as one the
     * cancellation withdrew, doesn't hide it.
     */
    async afterRestore(transaction: JobTransaction, row: SessionRow) {
      const covered = await unsentCover(transaction, row);
      if (covered) await (deps.notice ?? coverNotice()).enqueue(transaction, { requestId: covered.id, kind: 'covered' }, { round: row.restoreCount });
    },
  };
}
