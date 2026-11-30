// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, classCoverRequests, classSessions, forGym, staffProfiles, writeAudit } from '@plaingym/db';
import { AppError, createTranslator, type Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, deliveryAcceptance, type Email } from '../../infra/email/index.js';
import type { JobContext, JobTransaction, Jobs } from '../../infra/jobs/index.js';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../../emails/_shared/index.js';
import { readGymSettings } from '../settings/settings.js';
import messages from '../../../../../locales/en/schedule/cover-email.json' with { type: 'json' };

const t = createTranslator({ 'schedule/cover-email': messages });
export const coverNoticeJob = 'schedule.cover.notice';
export const coverNoticeKinds = ['requested', 'covered'] as const;
export type CoverNoticeKind = typeof coverNoticeKinds[number];
// Read from stored jobs: a newer release may add keys, which this one ignores after a rollback.
export const coverNoticePayload = z.object({ requestId: idSchema, kind: z.enum(coverNoticeKinds) });
export type CoverNoticePayload = z.infer<typeof coverNoticePayload>;
/**
 * The email's delivery key, and the job's idempotency key except for a restore's or a swap back's job (`enqueue`'s
 * options): one email of each kind per request, ever.
 */
export const coverNoticeKey = (kind: CoverNoticeKind, requestId: string) => `schedule.cover.${kind}:${requestId}`;
export const coverNoticeMaxAttempts = 12;
export const coverNoticeSentAction = 'schedule.cover.notice_sent';

export interface CoverNoticeOptions {
  jobs: Pick<Jobs, 'enqueue'>;
  accounts: Pick<AccountService, 'staffEmails' | 'userEmail'>;
  /** The gym's SMTP transport (or the demo outbox), its origin and name; null when the gym has no email settings. */
  prepare(gymId: string): Promise<{ email: Email; origin: string; gymName?: string } | null>;
  scope?: typeof forGym;
  clock?: Clock;
}

const oneLine = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
/** A login email that can go in one `To` header; anything else is left out rather than breaking the header. */
const addressable = (value: string) => /^[^\s@<>,;"\r\n\0]+@[^\s@<>,;"\r\n\0]+$/.test(value);
/** Trims and drops repeats without regard to case, keeping each address's first spelling. */
function distinct(addresses: readonly string[], except: readonly string[] = []) {
  const seen = new Set(except.map(value => value.trim().toLowerCase())), out: string[] = [];
  for (const value of addresses.map(address => address.trim())) {
    const key = value.toLowerCase();
    if (seen.has(key) || !addressable(value)) continue;
    seen.add(key); out.push(value);
  }
  return out;
}
function trustedOrigin(value: string): URL {
  const origin = new URL(value);
  if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('Invalid cover notice origin');
  return origin;
}

/**
 * Cover request emails. A new request emails the gym's owners, admins and coaches other than the coach who asked, in one
 * message to them all; a cover emails the coach who asked. Each is sent at most once per request, through the gym's own
 * email settings, after the job rereads the request: one withdrawn or covered before its `requested` email goes sends
 * nothing.
 */
export function createCoverNotice(options: CoverNoticeOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const deliveries = createEmailDeliveries({ scope, clock });

  /** The request, its session, the gym's timezone and both profiles, read in one transaction. */
  const read = (gymId: string, requestId: string) => scope(gymId, async tx => {
    const [request] = await tx.select().from(classCoverRequests).where(eq(classCoverRequests.id, requestId));
    if (!request) return null;
    const [session] = await tx.select().from(classSessions).where(eq(classSessions.id, request.sessionId));
    if (!session) return null;
    const { timezone } = await readGymSettings(tx, gymId);
    const ids = request.coveredBy ? [request.requestedBy, request.coveredBy] : [request.requestedBy];
    const profiles = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, userId: staffProfiles.userId })
      .from(staffProfiles).where(inArray(staffProfiles.id, ids));
    const profile = (id: string | null) => profiles.find(row => row.id === id) ?? null;
    return { request, session, timezone, requester: profile(request.requestedBy), coverer: profile(request.coveredBy) };
  });
  /** The `notice_sent` audit; `repair` writes it only when a crash after the send lost it. The session lock serializes both. */
  const audit = (gymId: string, sessionId: string, notice: CoverNoticePayload, recipients: number, repair: boolean) => scope(gymId, async tx => {
    await tx.select({ id: classSessions.id }).from(classSessions).where(eq(classSessions.id, sessionId)).for('update');
    if (repair) {
      const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
        eq(auditEvents.gymId, gymId), eq(auditEvents.action, coverNoticeSentAction), eq(auditEvents.targetId, sessionId)));
      if (rows.some(row => {
        const after = row.after as { requestId?: unknown; kind?: unknown } | null;
        return after?.requestId === notice.requestId && after.kind === notice.kind;
      })) return;
    }
    await writeAudit(tx, { gymId, actorKind: 'system', action: coverNoticeSentAction, targetType: 'schedule', targetId: sessionId,
      after: { requestId: notice.requestId, kind: notice.kind, recipients }, occurredAt: clock.now() });
  });

  async function send(payload: unknown, context: JobContext) {
    const notice = coverNoticePayload.parse(payload), gymId = context.gymId;
    const found = await read(gymId, notice.requestId);
    if (!found) return;
    const { request, session, timezone, requester, coverer } = found;
    const requesterEmail = requester?.userId ? await options.accounts.userEmail(gymId, requester.userId) : null;
    let to: string[];
    if (notice.kind === 'requested') {
      // Only while someone can still take it: the request is open and its class is scheduled and hasn't started.
      if (request.status !== 'open' || session.status !== 'scheduled' || session.startsAt <= context.clock.now()) return;
      to = distinct(await options.accounts.staffEmails(gymId, ['owner', 'admin', 'coach']), requesterEmail ? [requesterEmail] : []);
    } else {
      if (request.status !== 'covered' || !coverer) return;
      // An earlier attempt's email was accepted but its audit lost: write it, never send again (a cover email has one recipient).
      const repaired = async () => {
        if (await deliveries.state(gymId, coverNoticeKey('covered', notice.requestId)) !== 'accepted') return false;
        await audit(gymId, session.id, notice, 1, true);
        return true;
      };
      // A cancellation leaves the covered request as it is, so the class itself must still be on.
      if (session.status !== 'scheduled') {
        if (await repaired()) return;
        logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'session_cancelled' });
        return;
      }
      // A swap after the cover gave the class to another coach: the email would name the wrong one.
      if (session.coachId !== request.coveredBy) {
        if (await repaired()) return;
        logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'coach_changed' });
        return;
      }
      to = requesterEmail ? distinct([requesterEmail]) : [];
    }
    if (!to.length) { logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'no_recipient' }); return; }
    const prepared = await options.prepare(gymId);
    if (!prepared) { logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'no_mailer' }); return; }
    const url = new URL(`/admin/schedule?session=${encodeURIComponent(session.id)}`, trustedOrigin(prepared.origin)).href;
    const message = await renderCoverNotice({ kind: notice.kind, gymName: prepared.gymName ?? '', className: session.name,
      startsAt: session.startsAt, timezone, requester: requester?.name ?? '', coach: coverer?.name ?? '', note: request.note, url });
    const key = coverNoticeKey(notice.kind, notice.requestId);
    let result;
    try {
      result = await deliveries.send(gymId, key, prepared.email, { to: to.join(', '), ...message });
    } catch (error) {
      // A refusal before acceptance is retried; a send that may have been accepted is never sent again.
      if (deliveryAcceptance(error) === 'not_accepted') throw error;
      logInfo('schedule.cover_notice_uncertain', { gymId, requestId: notice.requestId, kind: notice.kind });
      return;
    }
    if (result.status === 'skipped') {
      // An earlier attempt's send: make sure its audit exists, never send again.
      if (result.state === 'accepted') await audit(gymId, session.id, notice, to.length, true);
      return;
    }
    if (result.status === 'suppressed') {
      logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: result.reason });
      return;
    }
    await audit(gymId, session.id, notice, to.length, false);
  }

  return {
    /**
     * Enqueues the email in the cover change's own transaction, so both commit together or not at all. A restore passes
     * its round, and a coach change that gives the class back to its covering coach the session's new revision (`swap`),
     * so a cover email a cancellation or a swap skipped is queued again under a job key of its own, while the shared
     * delivery key still sends it at most once.
     */
    async enqueue(transaction: JobTransaction, payload: CoverNoticePayload, { round, swap }: { round?: number; swap?: number } = {}) {
      const notice = coverNoticePayload.parse(payload), key = coverNoticeKey(notice.kind, notice.requestId);
      const { timezone } = await readGymSettings(transaction.tx, transaction.gymId);
      await options.jobs.enqueue(coverNoticeJob, notice, { gymId: transaction.gymId, timezone,
        idempotencyKey: round !== undefined ? `${key}:restored:${round}` : swap !== undefined ? `${key}:swapped:${swap}` : key,
        maxAttempts: coverNoticeMaxAttempts }, transaction);
    },
    send,
  };
}
export type CoverNotice = ReturnType<typeof createCoverNotice>;

/** The email: who asked, or who covers, the class with its local date and time, the request's note, and a link to it. */
export function renderCoverNotice(input: { kind: CoverNoticeKind; gymName: string; className: string; startsAt: Date; timezone: string;
  requester: string; coach: string; note: string | null; url: string }) {
  const gymName = oneLine(input.gymName) || t('schedule/cover-email:gym');
  const values = { class: oneLine(input.className), requester: oneLine(input.requester), coach: oneLine(input.coach), gym: gymName,
    date: new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: input.timezone }).format(input.startsAt),
    time: new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone: input.timezone }).format(input.startsAt) };
  const note = input.kind === 'requested' && input.note?.trim() ? input.note.trim() : null;
  const subjectKey = `schedule/cover-email:${input.kind}Subject`;
  return renderEmail({ gymName, language: 'en', t, subjectKey, subjectValues: values,
    footerKey: 'schedule/cover-email:footer', footerValues: { gym: gymName },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: subjectKey, values }),
      createElement(EmailText, { t, messageKey: `schedule/cover-email:${input.kind}Body`, values }),
      note ? createElement(EmailText, { t, messageKey: 'schedule/cover-email:requestedNote', values: { note } }) : null,
      createElement(EmailButton, { t, messageKey: `schedule/cover-email:${input.kind}Action`, href: input.url })),
  });
}

let configured: CoverNotice | undefined;
/** Composition supplies the notice before routes or the worker run. */
export function configureCoverNotice(value: CoverNotice) { configured = value; }
export function coverNotice(): CoverNotice {
  if (!configured) throw new AppError('unavailable', 'Cover notices are not configured');
  return configured;
}

export function createCoverNoticeJobs(read: () => Pick<CoverNotice, 'send'> = coverNotice): readonly JobRegistration[] {
  return [{ id: coverNoticeJob, lane: 'notices', async handler(payload, context) { await read().send(payload, context); } }];
}
export const jobs = createCoverNoticeJobs();
