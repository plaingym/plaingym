// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNull } from 'drizzle-orm';
import { jsx } from 'hono/jsx';
import { z } from 'zod';
import { forGym, households, members } from '@plaingym/db';
import { type Clock, type Translator } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, normalizeAddress, recipientDigest, type Email } from '../../infra/email/index.js';
import type { JobContext, Jobs } from '../../infra/jobs/index.js';
import { createGymSettingsAccessor } from '../../areas/settings/settings.js';
import { currentLanguage, withLocale } from '../../core/context-locale.js';
import { createContextTranslator, personLocale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { rateLimitStore, type SharedRateLimitStore } from '../../core/rate-limit.js';

export const staffNoticeJob = 'public.pages.staff_notice';
export const staffDigestJob = 'public.pages.staff_digest';
/** Intakes in a gym's hour whose notice goes out one by one; later ones in that hour wait for one digest. */
export const individualNoticeLimit = 20;
const hourMs = 3_600_000;
// The digest runs a minute after its hour, so an intake counted in the hour's last moments is in it.
const digestDelayMs = 60_000;
// An hour's "more" count is kept three days, longer than a digest's retries (about a day and a half).
const moreKeepMs = 72 * hourMs;
const noticeBudget = 'public.staff_notice', moreBudget = 'public.staff_notice.more';
// The "more" counter only counts: it stays below the counter column's range and never refuses.
const moreLimit = 1_000_000;
const digestPayload = z.strictObject({ hourStart: z.number().int().nonnegative() });
export const storedDigestPayload = z.object(digestPayload.shape);
type Counters = Pick<SharedRateLimitStore, 'consume'> & Required<Pick<SharedRateLimitStore, 'count'>>;
/** The queued payload carries identifiers only; the visitor's details are read when the notice is sent. */
const noticePayload = z.strictObject({ kind: z.enum(['trial', 'drop-in']), memberId: idSchema });
// Read from a stored job: a newer release may add keys, which this one ignores after a rollback.
export const storedNoticePayload = z.object(noticePayload.shape);
type Notice = z.infer<typeof noticePayload>;
interface Intake { name: string; contact: string; email: string; phone: string | null }

// Each visitor value stays on its own line: a stored line break can't add paragraphs to the notice.
const line = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim();

async function compose(t: Translator, gymName: string, kind: Notice['kind'], intake: Intake) {
  const subject = t('public/pages:staffSubject', { gym: gymName, kind: t('public/pages:' + kind) });
  const text = t('public/pages:staffBody', {
    name: line(intake.name), contact: line(intake.contact), email: intake.email, phone: line(intake.phone ?? ''),
  });
  const html = await jsx('p', { lang: currentLanguage(), style: 'white-space:pre-wrap' }, text).toString();
  return { subject, text, html };
}

async function composeDigest(t: Translator, gymName: string, count: number, link: string) {
  const subject = t('public/pages:staffDigestSubject', { gym: gymName, count });
  const text = t('public/pages:staffDigestBody', { count, limit: individualNoticeLimit, link });
  const html = await jsx('p', { lang: currentLanguage(), style: 'white-space:pre-wrap' }, text).toString();
  return { subject, text, html };
}

/**
 * Where an hour's intakes past the 20 are counted: a counter of the hour's own, in a window that ends at least
 * `moreKeepMs` after the hour, so the hourly sweep keeps it while the digest can still run.
 */
function moreWindow(gymId: string, hourStart: number) {
  return { gymId, routeKey: moreBudget, clientKey: String(hourStart), now: hourStart + moreKeepMs, windowMs: moreKeepMs };
}

/** Counters in this process, for an app built without the shared store; they hold only the windows still open. */
function localCounters(clock: Clock): Counters {
  const counts = new Map<string, { count: number; expiresAt: number }>();
  const slot = (input: { gymId: string | null; routeKey: string; clientKey: string; now: number; windowMs: number }) =>
    [input.gymId, input.routeKey, input.clientKey, Math.floor(input.now / input.windowMs) * input.windowMs].join('\u0000');
  return {
    async consume(input) {
      const start = Math.floor(input.now / input.windowMs) * input.windowMs, key = slot(input), now = clock.now().getTime();
      // Like the shared store's sweep, a window goes once it has ended.
      for (const [other, entry] of counts) if (entry.expiresAt <= now) counts.delete(other);
      const count = Math.min((counts.get(key)?.count ?? 0) + 1, input.limit + 1);
      counts.set(key, { count, expiresAt: start + input.windowMs });
      return { allowed: count <= input.limit, resetAt: start + input.windowMs };
    },
    async count(input) { return counts.get(slot(input))?.count ?? 0; },
  };
}

export interface PublicStaffNoticesOptions {
  jobs: Jobs;
  accounts: Pick<AccountService, 'staffRecipients'>;
  /** The gym's SMTP transport (or the demo outbox), its origin and name; null when an ordinary install has no SMTP yet. */
  prepare(gymId: string): Promise<{ email: Email; origin: string; gymName: string } | null>;
  scope?: typeof forGym;
  clock?: Clock;
  settings?: GymSettingsAccessor;
  t?: Translator;
  /** Counts each gym's intake notices by the hour; the runtime's shared counters, else this process's own. */
  counters?: Pick<SharedRateLimitStore, 'consume' | 'count'>;
}

/**
 * Trial and drop-in staff notices, queued after the intake commits. Recipients are always the gym's owners and
 * admins, never the visitor, which is what exempts the notice from the member-email switch.
 */
export function createPublicStaffNotices(options: PublicStaffNoticesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  const deliveries = createEmailDeliveries({ scope, clock });
  const t = options.t ?? createContextTranslator();
  const noticeKey = ({ kind, memberId }: Notice) => `public.${kind}.staff_notice:${memberId}`;
  /** The hook the public pages call after commit; extra intake fields are ignored so no visitor data is queued. */
  const fallbackCounters = localCounters(clock);
  const counters = (): Counters => {
    const shared = options.counters ?? rateLimitStore();
    return shared?.count ? { consume: shared.consume.bind(shared), count: shared.count.bind(shared) } : fallbackCounters;
  };
  /**
   * Whether this intake's notice goes out by itself: the gym's first notices of the hour do. A counter that can't be
   * written answers yes, so the count never costs an intake its notice.
   */
  async function withinHourlyLimit(gymId: string, now: number): Promise<boolean> {
    try {
      const result = await counters().consume({ gymId, routeKey: noticeBudget, clientKey: '*', now, windowMs: hourMs, limit: individualNoticeLimit });
      return result.allowed || result.failed === true;
    } catch { return true; }
  }
  async function publish(gymId: string, intake: Notice) {
    const notice = noticePayload.parse({ kind: intake.kind, memberId: intake.memberId });
    const gym = await settings.get(gymId);
    const now = clock.now().getTime(), hourStart = Math.floor(now / hourMs) * hourMs;
    if (await withinHourlyLimit(gymId, now)) {
      await options.jobs.enqueue(staffNoticeJob, notice, { gymId, timezone: gym.timezone, idempotencyKey: noticeKey(notice), maxAttempts: 18 });
      return;
    }
    // A count that can't be kept sends the notice by itself instead, so the intake is never left unreported.
    const counted = await counters().consume({ ...moreWindow(gymId, hourStart), limit: moreLimit }).then(result => result.allowed, () => false);
    if (!counted) {
      await options.jobs.enqueue(staffNoticeJob, notice, { gymId, timezone: gym.timezone, idempotencyKey: noticeKey(notice), maxAttempts: 18 });
      return;
    }
    // One digest job a gym-hour: the key collapses every later intake of the hour into it.
    await options.jobs.enqueue(staffDigestJob, { hourStart }, { gymId, timezone: gym.timezone, runAt: new Date(hourStart + hourMs + digestDelayMs),
      idempotencyKey: `public.staff_digest:${hourStart}`, maxAttempts: 18 });
  }
  /** Owners and admins, deduplicated and keyed case-insensitively, but sent to each address as stored. */
  async function readers(gymId: string) {
    return new Map((await options.accounts.staffRecipients(gymId, ['owner', 'admin']))
      .map(staff => [normalizeAddress(staff.email), { to: staff.email.trim(), language: staff.language }] as const));
  }
  async function sendDigest(payload: unknown, context: JobContext) {
    const { hourStart } = storedDigestPayload.parse(payload), gymId = context.gymId;
    const count = await counters().count(moreWindow(gymId, hourStart));
    // An unreadable counter retries the job rather than dropping the digest.
    if (!Number.isFinite(count)) throw new Error('The intake counter could not be read');
    if (count <= 0) return;
    const prepared = await options.prepare(gymId);
    if (!prepared) return;
    const link = new URL('/admin/leads', prepared.origin).href;
    const recipients = await readers(gymId), gymLocale = await scope(gymId, tx => readGymLocale(tx, gymId));
    let failure: unknown;
    for (const [address, { to, language }] of recipients) {
      const message = await withLocale(personLocale(language, gymLocale), () => composeDigest(t, prepared.gymName, count, link));
      // One send-state key per hour and recipient: a retried job never sends a second digest.
      try { await deliveries.send(gymId, `public.staff_digest:${hourStart}:${recipientDigest(address)}`, prepared.email, { to, ...message }); }
      catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  }
  async function send(payload: unknown, context: JobContext) {
    const notice = storedNoticePayload.parse(payload), gymId = context.gymId;
    const prepared = await options.prepare(gymId);
    if (!prepared) return;
    const [intake] = await scope(gymId, tx => tx.select({ firstName: members.firstName, lastName: members.lastName,
      contact: households.name, email: households.email, phone: households.phone }).from(members)
      .innerJoin(households, eq(households.id, members.householdId))
      .where(and(eq(members.id, notice.memberId), isNull(members.anonymizedAt))));
    // An erased intake has nothing left to report.
    if (!intake) return;
    const recipients = await readers(gymId);
    const gymLocale = await scope(gymId, tx => readGymLocale(tx, gymId));
    let failure: unknown;
    // One send-state key per recipient: a retry resends only to staff the message provably did not reach.
    for (const [address, { to, language }] of recipients) {
      // Each notice is written in its reader's own language, else the gym's.
      const message = await withLocale(personLocale(language, gymLocale), () => compose(t, prepared.gymName, notice.kind,
        { name: intake.firstName + ' ' + intake.lastName, contact: intake.contact, email: intake.email ?? '', phone: intake.phone }));
      const key = noticeKey(notice) + ':' + recipientDigest(address);
      try { await deliveries.send(gymId, key, prepared.email, { to, ...message }); }
      catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  }
  return { publish, send, sendDigest };
}
export type PublicStaffNotices = ReturnType<typeof createPublicStaffNotices>;
