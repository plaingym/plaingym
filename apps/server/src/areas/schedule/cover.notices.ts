// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';
import { and, eq, inArray, isNotNull, like, or } from 'drizzle-orm';
import { auditEvents, classCoverRequests, classSessions, emailDeliveries, forGym, staffProfiles, staffRoles, writeAudit } from '@plaingym/db';
import { AppError, type Clock, type StaffRole } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator, currentFormattingLocale, currentLanguage, personLocale, withLocale, type Locale } from '../../core/language.js';
import { logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, DeliveryError, deliveryAcceptance, normalizeAddress, type Email, type EmailMessage } from '../../infra/email/index.js';
import type { JobContext, JobTransaction, Jobs } from '../../infra/jobs/index.js';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../../emails/_shared/index.js';
import { readGymSettings } from '../settings/settings.js';
import messages from '../../../../../locales/en/schedule/cover-email.json' with { type: 'json' };

const t = createContextTranslator({ 'schedule/cover-email': messages });
export const coverNoticeJob = 'schedule.cover.notice';
export const coverNoticeKinds = ['requested', 'covered'] as const;
export type CoverNoticeKind = typeof coverNoticeKinds[number];
// Read from stored jobs: a newer release may add keys, which this one ignores after a rollback.
export const coverNoticePayload = z.object({ requestId: idSchema, kind: z.enum(coverNoticeKinds),
  // A request email's languages as they were when cover was asked for: the gym's, and each staff user's own. Fixed with
  // the job, so a retry groups the recipients as the first attempt did. Absent: everyone reads English. A rollback to the
  // previous minor within a partly sent notice's retry window can send one email twice, in English: that release ignores
  // this field, finds the plain key unsent and emails everyone in English, so a group already sent in its own language
  // gets a second copy. If the English group was the one already sent, it finds the plain key accepted and sends nothing
  // more, so the other groups are not emailed.
  languages: z.object({ gym: z.string(), staff: z.record(z.string(), z.string()) }).optional() });
export type CoverNoticePayload = z.infer<typeof coverNoticePayload>;
/**
 * The email's delivery key, and the job's idempotency key except for a restore's or a swap back's job (`enqueue`'s
 * options): one email of each kind per request, ever.
 */
export const coverNoticeKey = (kind: CoverNoticeKind, requestId: string) => `schedule.cover.${kind}:${requestId}`;
export const coverNoticeMaxAttempts = 12;
export const coverNoticeSentAction = 'schedule.cover.notice_sent';
/** The staff roles a request email goes to. */
const requestRoles: readonly StaffRole[] = ['owner', 'admin', 'coach'];
/** What a delivery record keeps of its message: how many it was addressed to. */
const deliveredCount = z.object({ recipients: z.number().int().positive() });

export interface CoverNoticeOptions {
  jobs: Pick<Jobs, 'enqueue'>;
  accounts: Pick<AccountService, 'staffLogins' | 'userEmail'>;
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

/** The languages a request email goes out in, or nothing when every recipient reads English. */
async function requestLanguages(tx: JobTransaction['tx'], gymId: string): Promise<CoverNoticePayload['languages']> {
  const gym = personLocale(null, await readGymLocale(tx, gymId)).language;
  // Only the profiles of those who can receive it: a login holding one of the roles now.
  const rows = await tx.select({ userId: staffRoles.userId, language: staffProfiles.language }).from(staffProfiles)
    .innerJoin(staffRoles, and(eq(staffRoles.gymId, staffProfiles.gymId), eq(staffRoles.userId, staffProfiles.userId)))
    .where(and(isNotNull(staffProfiles.language), inArray(staffRoles.role, [...requestRoles])));
  const staff = Object.fromEntries(rows.map(row => [row.userId, row.language!]));
  return gym === 'en' && rows.every(row => row.language === 'en') ? undefined : { gym, staff };
}

/**
 * Cover request emails. A new request emails the gym's owners, admins and coaches other than the coach who asked, in one
 * message to all who read the same language; a cover emails the coach who asked. Each recipient reads it in their own
 * language, else the gym's. Each is sent at most once per request and language, through the gym's own email settings,
 * after the job rereads the request: one withdrawn or covered before its `requested` email goes sends nothing, and
 * neither email goes once the class has started. Every attempt first writes the audit of an accepted email that lacks it
 * and whose recipient count is known.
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
    const gym = await readGymLocale(tx, gymId);
    const ids = request.coveredBy ? [request.requestedBy, request.coveredBy] : [request.requestedBy];
    const profiles = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, userId: staffProfiles.userId,
      language: staffProfiles.language }).from(staffProfiles).where(inArray(staffProfiles.id, ids));
    const profile = (id: string | null) => profiles.find(row => row.id === id) ?? null;
    return { request, session, timezone, gym, requester: profile(request.requestedBy), coverer: profile(request.coveredBy) };
  });
  type Found = NonNullable<Awaited<ReturnType<typeof read>>>;
  /**
   * The addresses grouped by the language each reads: their own staff language, else the gym's. Each group is one message
   * with a delivery key of its own, English keeping the request's plain key. A cover email has one recipient, who keeps
   * that key whatever they read.
   */
  function groups(notice: CoverNoticePayload, found: Found, to: readonly string[], logins: readonly { userId: string; email: string }[]) {
    const own = new Map<string, string>(), languages = notice.kind === 'requested' ? notice.languages : undefined;
    for (const login of logins) {
      const language = languages?.staff[login.userId];
      if (language) own.set(normalizeAddress(login.email), language);
    }
    const byLanguage = new Map<string, { locale: Locale; to: string[] }>();
    for (const address of to) {
      const locale = personLocale(notice.kind === 'covered' ? found.requester?.language
        : own.get(normalizeAddress(address)) ?? languages?.gym ?? 'en', found.gym);
      const group = byLanguage.get(locale.language);
      if (group) group.to.push(address);
      else byLanguage.set(locale.language, { locale, to: [address] });
    }
    const base = coverNoticeKey(notice.kind, notice.requestId);
    return [...byLanguage.values()].map(group => ({ ...group,
      key: notice.kind === 'covered' || group.locale.language === 'en' ? base : `${base}:${group.locale.language}` }));
  }
  /**
   * `deliveries.send`, storing how many the message is addressed to in the reservation's own transaction, so an accepted
   * delivery keeps its count whoever joins or leaves the staff later. Nothing is sent, and nothing returned, under a key
   * whose message was accepted or may have been.
   */
  async function deliver(gymId: string, key: string, email: Email, message: EmailMessage, recipients: number) {
    let reservation;
    try {
      reservation = await scope(gymId, async tx => {
        const held = await deliveries.reserve(tx, gymId, key);
        if (held) await deliveries.remember(tx, held, { recipients });
        return held;
      });
    } catch (error) {
      throw new DeliveryError('not_accepted', 'Email delivery could not be reserved', { cause: error });
    }
    return reservation ? deliveries.attempt(reservation, email, message) : undefined;
  }
  /**
   * The `notice_sent` audit of the recipients of accepted messages that no earlier one counts: none for a repeated job,
   * the lost one after a crash, and the rest once a retry reaches another language's. Each delivery counts what was
   * stored with it; `unstored` gives the count of one accepted without it (by an earlier release). The session lock
   * serializes them. Answers whether any of the notice's messages has been accepted.
   */
  const audit = (gymId: string, sessionId: string, notice: CoverNoticePayload, unstored: ReadonlyMap<string, number>) => scope(gymId, async tx => {
    await tx.select({ id: classSessions.id }).from(classSessions).where(eq(classSessions.id, sessionId)).for('update');
    const base = coverNoticeKey(notice.kind, notice.requestId);
    const accepted = await tx.select({ key: emailDeliveries.key, result: emailDeliveries.commandResult }).from(emailDeliveries)
      .where(and(eq(emailDeliveries.gymId, gymId), eq(emailDeliveries.state, 'accepted'),
        or(eq(emailDeliveries.key, base), like(emailDeliveries.key, `${base}:%`))));
    const reached = accepted.reduce((total, row) =>
      total + (deliveredCount.safeParse(row.result).data?.recipients ?? unstored.get(row.key) ?? 0), 0);
    const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
      eq(auditEvents.gymId, gymId), eq(auditEvents.action, coverNoticeSentAction), eq(auditEvents.targetId, sessionId)));
    const counted = rows.reduce((total, row) => {
      const after = row.after as { requestId?: unknown; kind?: unknown; recipients?: unknown } | null;
      return after?.requestId === notice.requestId && after.kind === notice.kind ? total + Number(after.recipients) : total;
    }, 0);
    if (reached > counted) await writeAudit(tx, { gymId, actorKind: 'system', action: coverNoticeSentAction, targetType: 'schedule',
      targetId: sessionId, after: { requestId: notice.requestId, kind: notice.kind, recipients: reached - counted }, occurredAt: clock.now() });
    return accepted.length > 0;
  });

  async function send(payload: unknown, context: JobContext) {
    const notice = coverNoticePayload.parse(payload), gymId = context.gymId;
    const found = await read(gymId, notice.requestId);
    if (!found) return;
    const { request, session, timezone, requester, coverer } = found;
    // An earlier attempt's email may have been accepted and its audit lost: write it before anything here can return.
    // A cover email has one recipient, so one accepted without a stored count reached one, and is never sent again. A
    // request email without one is left to the audit after the send, which knows its groups.
    const accepted = await audit(gymId, session.id, notice,
      new Map(notice.kind === 'covered' ? [[coverNoticeKey('covered', notice.requestId), 1]] : []));
    if (notice.kind === 'covered' && accepted) return;
    let to: string[], logins: Awaited<ReturnType<CoverNoticeOptions['accounts']['staffLogins']>> = [];
    if (notice.kind === 'requested') {
      // Only while someone can still take it: the request is open and its class is scheduled and hasn't started.
      if (request.status !== 'open' || session.status !== 'scheduled' || session.startsAt <= context.clock.now()) return;
      // One read of every recipient's address; the coach who asked is left out of it.
      logins = await options.accounts.staffLogins(gymId, requestRoles);
      const own = logins.find(login => login.userId === requester?.userId)?.email;
      to = distinct(logins.map(login => login.email), own ? [own] : []);
    } else {
      if (request.status !== 'covered' || !coverer) return;
      // A cancellation leaves the covered request as it is, so the class itself must still be on. A swap after the cover
      // may have given it to another coach, and the email would name the wrong one. A started class needs no news of its
      // cover, however late the swap or the retry that brought the email here.
      const reason = session.status !== 'scheduled' ? 'session_cancelled' : session.coachId !== request.coveredBy ? 'coach_changed'
        : session.startsAt <= context.clock.now() ? 'session_started' : null;
      if (reason) {
        logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason });
        return;
      }
      const requesterEmail = requester?.userId ? await options.accounts.userEmail(gymId, requester.userId) : null;
      to = requesterEmail ? distinct([requesterEmail]) : [];
    }
    if (!to.length) { logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'no_recipient' }); return; }
    const prepared = await options.prepare(gymId);
    if (!prepared) { logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: 'no_mailer' }); return; }
    const url = new URL(`/admin/schedule?session=${encodeURIComponent(session.id)}`, trustedOrigin(prepared.origin)).href;
    let failure: unknown;
    const languageGroups = groups(notice, found, to, logins);
    for (const group of languageGroups) {
      const message = await withLocale(group.locale, () => renderCoverNotice({ kind: notice.kind, gymName: prepared.gymName ?? '',
        className: session.name, startsAt: session.startsAt, timezone, requester: requester?.name ?? '', coach: coverer?.name ?? '',
        note: request.note, url }));
      let result;
      try {
        result = await deliver(gymId, group.key, prepared.email, { to: group.to.join(', '), ...message }, group.to.length);
      } catch (error) {
        // A refusal before acceptance is retried, after the other languages' messages go; a send that may have been
        // accepted is never sent again.
        if (deliveryAcceptance(error) === 'not_accepted') failure ??= error;
        else logInfo('schedule.cover_notice_uncertain', { gymId, requestId: notice.requestId, kind: notice.kind });
        continue;
      }
      if (result?.status === 'suppressed') {
        logInfo('schedule.cover_notice_skipped', { gymId, requestId: notice.requestId, kind: notice.kind, reason: result.reason });
      }
    }
    // Audited before a refusal is thrown for the retry, which may never succeed or find the request still open.
    await audit(gymId, session.id, notice, new Map(languageGroups.map(group => [group.key, group.to.length])));
    if (failure !== undefined) throw failure;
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
      const languages = notice.kind === 'requested' ? await requestLanguages(transaction.tx, transaction.gymId) : undefined;
      await options.jobs.enqueue(coverNoticeJob, { ...notice, ...(languages ? { languages } : {}) }, { gymId: transaction.gymId, timezone,
        idempotencyKey: round !== undefined ? `${key}:restored:${round}` : swap !== undefined ? `${key}:swapped:${swap}` : key,
        maxAttempts: coverNoticeMaxAttempts }, transaction);
    },
    send,
  };
}
export type CoverNotice = ReturnType<typeof createCoverNotice>;

/**
 * The email, in the current locale: who asked, or who covers, the class with its local date and time, the request's note,
 * and a link to it.
 */
export function renderCoverNotice(input: { kind: CoverNoticeKind; gymName: string; className: string; startsAt: Date; timezone: string;
  requester: string; coach: string; note: string | null; url: string }) {
  const gymName = oneLine(input.gymName) || t('schedule/cover-email:gym'), locale = currentFormattingLocale();
  const values = { class: oneLine(input.className), requester: oneLine(input.requester), coach: oneLine(input.coach), gym: gymName,
    date: new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: input.timezone }).format(input.startsAt),
    time: new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone: input.timezone }).format(input.startsAt) };
  const note = input.kind === 'requested' && input.note?.trim() ? input.note.trim() : null;
  const subjectKey = `schedule/cover-email:${input.kind}Subject`;
  return renderEmail({ gymName, language: currentLanguage(), t, subjectKey, subjectValues: values,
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
