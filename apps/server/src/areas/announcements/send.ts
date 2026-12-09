// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import { announcementRecipients, announcementSmsRecipients, announcements, forGym, staffRoles, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, languagePacks, smsSegments, type Clock } from '@plaingym/shared';
import { normalizePhone } from '@plaingym/shared/phone';
import { localDate } from '@plaingym/shared/time';
import { announcementDraftSchema, announcementsContracts, sendAnnouncementSchema, type AnnouncementDraft, type SendAnnouncement } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as systemClock } from '../../core/clock.js';
import { type Email } from '../../infra/email/index.js';
import { withJobTransaction, type Jobs } from '../../infra/jobs/index.js';
import type { SmtpResolver } from '../settings/smtp.js';
import { createGymSettingsAccessor, createSettingsService, readGymSettings } from '../settings/settings.js';
import { renderAnnouncement } from '../../emails/announcements/send.js';
import messages from '../../../../../locales/en/announcements/send.json' with { type: 'json' };
import { readAudience, readSmsAudience } from './audience.js';
import { announcementSmsJob, announcementSmsJobKey, createAnnouncementSmsDelivery, nextAnnouncementSmsTime, type AnnouncementSmsOptions } from './send.sms.js';
import { checkedAnnouncementSms, readerSmsBody } from './sms-text.js';
import { createContextTranslator, withLocale } from '../../core/language.js';
import { readReaderLocales } from '../members/reader-language.js';
import { remainingSmsSlots, takeSmsSlot } from '../../infra/sms/daily-cap.js';
import { createAnnouncementDelivery } from './send.delivery.js';
import { createAnnouncementHistory } from './send.history.js';

export const announcementSendJob = 'announcements.send';
export const announcementPayload = z.object({ announcementId: z.uuid() });
/** The text job also carries the gym name the length was checked with, for a rename before a deferred text goes out. */
const announcementSmsPayload = announcementPayload.extend({ checkedGymName: z.string().optional() });
export interface AnnouncementActor { gymId: string; userId: string }
export interface AnnouncementsOptions {
  scope?: typeof forGym; clock?: Clock; jobs: Jobs;
  smtp: Pick<SmtpResolver, 'configured'>;
  mailer(gymId: string): Promise<Email>;
  origin(gymId: string): Promise<string>;
  /** Trusted authentication lookup, never an address supplied by the request body. */
  senderEmail(gymId: string, userId: string): Promise<string>;
  demoMode?: boolean;
  demoEmailFor?(gymId: string): Email;
  sms?: AnnouncementSmsOptions;
}
const t = createContextTranslator({ 'announcements/send': messages });
/**
 * Refuses a text that is too long with the opt-out line of any shipped language, not only the recipients' current ones:
 * delivery reads the reader's language again, which can have changed by the time a deferred text goes out.
 */
function checkTextLength(gymName: string, body: string) {
  for (const { tag } of languagePacks) withLocale({ language: tag, formattingLocale: tag }, () => checkedAnnouncementSms(gymName, body));
}
/**
 * The segments the text takes in each language that has a phone reading it: each phone reads the opt-out line in its
 * own language, which can change the encoding. `most` is the largest count; with no phone yet it is the gym's language's.
 */
async function textSegments(tx: Transaction, gymId: string, groups: readonly { memberIds: string[] }[], gymName: string, body: string) {
  const locales = await readReaderLocales(tx, gymId, groups.length ? groups : [{}]);
  const byLanguage = new Map<string, { locale: (typeof locales)[number]; readers: number }>();
  for (const locale of locales) byLanguage.set(locale.language, { locale, readers: (byLanguage.get(locale.language)?.readers ?? 0) + 1 });
  const counted = [...byLanguage.entries()].map(([language, { locale, readers }]) =>
    ({ language, readers, segments: withLocale(locale, () => smsSegments(readerSmsBody(gymName, body)).segments) }));
  return { most: Math.max(...counted.map(item => item.segments)), languages: groups.length ? counted : [] };
}
const refuse = (reason: 'disabled' | 'no_smtp' | 'no_origin'): never => {
  const key = { disabled: 'disabled', no_smtp: 'noSmtp', no_origin: 'noOrigin' }[reason];
  throw new AppError('conflict', t(`announcements/send:${key}`), { reason: [reason] });
};
export function createAnnouncementsService(options: AnnouncementsOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  const settings = createGymSettingsAccessor({ scope }), gymSettings = createSettingsService({ scope });
  const demo = options.demoMode ?? process.env.DEMO_MODE === 'true';
  async function canonicalOrigin(gymId: string) {
    try {
      const origin = new URL(await options.origin(gymId));
      if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
        return refuse('no_origin');
      return origin.origin;
    } catch { return refuse('no_origin'); }
  }
  async function available(gymId: string) {
    const gym = await settings.get(gymId);
    if (!gym.memberEmailsEnabled) refuse('disabled');
    if (!demo && !await options.smtp.configured(gymId)) refuse('no_smtp');
    await canonicalOrigin(gymId);
    if (demo && !options.demoEmailFor) throw new AppError('unavailable', 'Announcement demo outbox is not configured');
    return gym;
  }
  async function mail(gymId: string) {
    const origin = await canonicalOrigin(gymId);
    const details = await gymSettings.get(gymId);
    if (demo && !options.demoEmailFor) throw new AppError('unavailable', 'Announcement demo outbox is not configured');
    const email = demo ? options.demoEmailFor!(gymId) : await options.mailer(gymId);
    return { email, origin, gymName: details.name };
  }
  async function manager(tx: Transaction, actor: AnnouncementActor) {
    const [role] = await tx.select({ id: staffRoles.id }).from(staffRoles)
      .where(and(eq(staffRoles.userId, actor.userId), inArray(staffRoles.role, ['owner', 'admin'])));
    if (!role) throw new AppError('forbidden', 'Announcement permission required');
  }
  const history = createAnnouncementHistory(scope);
  const delivery = createAnnouncementDelivery({ scope, clock, settings, t, mail });
  const smsDelivery = createAnnouncementSmsDelivery({ scope, clock, settings, jobs: options.jobs, ...(options.sms ? { sms: options.sms } : {}) });
  async function textReady(gymId: string) {
    if (!options.sms || !await options.sms.resolver.configured(gymId)) throw new AppError('conflict', 'Text provider is not configured', { reason: ['no_provider'] });
    const details = await gymSettings.get(gymId), gym = await settings.get(gymId);
    if (!gym.memberSmsEnabled) throw new AppError('conflict', 'Member texts are disabled', { reason: ['sms_disabled'] });
    return { gym, gymName: details.name };
  }
  return {
    ...history,
    async preview(gymId: string, input: AnnouncementDraft) {
      const draft = announcementDraftSchema.parse(input);
      await available(gymId);
      const text = draft.sms ? { ...await textReady(gymId), body: draft.sms.body } : undefined;
      if (text) checkTextLength(text.gymName, text.body);
      const now = clock.now();
      return scope(gymId, async tx => {
        const recipientCount = (await readAudience(tx, draft.audience)).recipients.length;
        if (!text) return { recipientCount };
        const day = localDate(nextAnnouncementSmsTime(now, text.gym.timezone) ?? now, text.gym.timezone);
        const smsCapDay = day === localDate(now, text.gym.timezone) ? 'today' as const : 'tomorrow' as const;
        const groups = await readSmsAudience(tx, draft.audience, text.gym.country);
        const segments = await textSegments(tx, gymId, groups, text.gymName, text.body);
        return {
          recipientCount,
          smsRecipientCount: groups.length,
          smsSegments: segments.most,
          smsLanguages: segments.languages,
          smsCapRemaining: await remainingSmsSlots(tx, gymId, day, text.gym.smsDailyCap),
          smsCapDay,
        };
      });
    },
    async testSms(actor: AnnouncementActor, input: z.infer<typeof announcementsContracts.testSms.body>) {
      const draft = announcementsContracts.testSms.body.parse(input);
      await scope(actor.gymId, tx => manager(tx, actor));
      if (!options.sms) throw new AppError('unavailable', 'Announcement text delivery is not configured');
      const resolved = await options.sms.resolver.resolve(actor.gymId), gym = await settings.get(actor.gymId);
      await scope(actor.gymId, tx => readSmsAudience(tx, draft.audience, gym.country));
      const phone = normalizePhone(draft.testTo, gym.country);
      if (!phone) throw new AppError('invalid_request', 'Enter a valid phone number', { testTo: ['invalid_phone'] });
      if (!resolved || resolved.gymId !== actor.gymId) throw new AppError('unavailable', 'Text provider is not configured');
      // A test of a text that preview and send would refuse takes no cap slot.
      checkTextLength(resolved.name, draft.sms.body);
      const body = readerSmsBody(resolved.name, draft.sms.body);
      const allowed = await scope(actor.gymId, async tx => {
        if (!await takeSmsSlot(tx, actor.gymId, clock.now(), gym.timezone, gym.smsDailyCap)) return false;
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId,
          action: 'announcement.sms_test_requested', targetType: 'user', targetId: actor.userId, occurredAt: clock.now() });
        return true;
      });
      if (!allowed) throw new AppError('conflict', 'Daily text cap reached', { reason: ['cap_reached'] });
      try { if ((await resolved.sms.sendSms({ to: phone, body })).status !== 'sent') throw new Error('Suppressed'); }
      catch { throw new AppError('unavailable', t('announcements/send:failed')); }
      return { sent: true as const };
    },
    async test(actor: AnnouncementActor, input: AnnouncementDraft) {
      const draft = announcementDraftSchema.parse(input);
      // Staff test mail uses the unwrapped transport, even when member email is disabled.
      if (!demo && !await options.smtp.configured(actor.gymId)) refuse('no_smtp');
      await scope(actor.gymId, tx => manager(tx, actor));
      const address = z.email().parse(await options.senderEmail(actor.gymId, actor.userId));
      const prepared = await mail(actor.gymId);
      await scope(actor.gymId, tx => writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId,
        action: 'announcement.test_requested', targetType: 'user', targetId: actor.userId, occurredAt: clock.now() }));
      try {
        const result = await prepared.email.sendEmail({ to: address, ...await renderAnnouncement({ ...draft, gymName: prepared.gymName, t }) });
        if (result.status !== 'sent') throw new Error('Suppressed');
      } catch { throw new AppError('unavailable', t('announcements/send:failed')); }
      return { sent: true as const };
    },
    async send(actor: AnnouncementActor, input: SendAnnouncement) {
      const draft = sendAnnouncementSchema.parse(input);
      const generation = draft.sendGeneration.toLowerCase();
      async function replay(tx: Transaction) {
        const [previous] = await tx.select().from(announcements).where(and(eq(announcements.gymId, actor.gymId), eq(announcements.sendGeneration, generation)));
        if (!previous) return;
        if (previous.createdBy !== actor.userId || previous.subject !== draft.subject || previous.body !== draft.body || previous.smsBody !== (draft.sms?.body ?? null)
          || JSON.stringify(previous.audience.statuses) !== JSON.stringify(draft.audience.statuses)
          || JSON.stringify(previous.audience.programIds) !== JSON.stringify(draft.audience.programIds))
          throw new AppError('conflict', 'This send generation belongs to another announcement');
        return previous.id;
      }
      const previousId = await scope(actor.gymId, async tx => { await manager(tx, actor); return replay(tx); });
      if (previousId) return history.get(actor.gymId, previousId);
      const gym = await available(actor.gymId);
      const text = draft.sms ? { ...await textReady(actor.gymId), body: draft.sms.body } : undefined;
      const id = await withJobTransaction(scope, actor.gymId, async transaction => {
        const { tx } = transaction;
        await manager(tx, actor);
        const previous = await replay(tx);
        if (previous) return previous;
        if (!(await readGymSettings(tx, actor.gymId)).memberEmailsEnabled) refuse('disabled');
        const id = uuidv7(clock.now().getTime());
        const [row] = await tx.insert(announcements).values({ id, sendGeneration: generation, gymId: actor.gymId, createdBy: actor.userId,
          subject: draft.subject, body: draft.body, audience: draft.audience, smsBody: draft.sms?.body ?? null, createdAt: clock.now() })
          .onConflictDoNothing({ target: [announcements.gymId, announcements.sendGeneration] }).returning();
        if (!row) {
          const previous = await replay(tx);
          if (!previous) throw new AppError('conflict', 'Announcement generation disappeared');
          return previous;
        }
        const smsGroups = draft.sms ? await readSmsAudience(tx, draft.audience, gym.country, { snapshot: true }) : [];
        // A text too long in any language rolls the whole announcement back.
        if (text) checkTextLength(text.gymName, text.body);
        const { recipients } = await readAudience(tx, draft.audience);
        for (let offset = 0; offset < recipients.length; offset += 100) await tx.insert(announcementRecipients)
          .values(recipients.slice(offset, offset + 100).map(recipient => ({ gymId: actor.gymId, announcementId: id,
            memberId: recipient.memberId, createdAt: clock.now(), updatedAt: clock.now() })));
        await tx.update(announcements).set({ recipientCount: recipients.length }).where(eq(announcements.id, id));
        // Both channels use the batch lane; queue email first so a large text batch cannot delay it.
        await options.jobs.enqueue(announcementSendJob, { announcementId: id }, {
          gymId: actor.gymId, timezone: gym.timezone, idempotencyKey: id, maxAttempts: 12,
        }, transaction);
        if (draft.sms) {
          const groups = smsGroups;
          for (let offset = 0; offset < groups.length; offset += 100) await tx.insert(announcementSmsRecipients)
            .values(groups.slice(offset, offset + 100).map(group => ({ gymId: actor.gymId, announcementId: id,
              memberId: group.memberIds[0]!, memberIds: group.memberIds, phoneDigest: options.sms!.phoneDigest(group.phone), createdAt: clock.now(), updatedAt: clock.now() })));
          const runAt = groups.length ? nextAnnouncementSmsTime(clock.now(), gym.timezone) : null;
          await tx.update(announcements).set({ smsRecipientCount: groups.length, smsScheduledFor: runAt,
            smsCompletedAt: groups.length ? null : clock.now() }).where(eq(announcements.id, id));
          if (groups.length) await options.jobs.enqueue(announcementSmsJob, { announcementId: id, checkedGymName: text?.gymName }, {
            gymId: actor.gymId, timezone: gym.timezone, ...(runAt ? { runAt } : {}),
            idempotencyKey: announcementSmsJobKey(id, runAt), maxAttempts: 12,
          }, transaction);
        }
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'announcement.queued',
          targetType: 'announcement', targetId: id, after: { recipientCount: recipients.length }, occurredAt: clock.now() });
        return id;
      });
      return history.get(actor.gymId, id);
    },
    async run(payload: unknown, gymId: string) { await delivery.run(gymId, announcementPayload.parse(payload).announcementId); },
    async runSms(payload: unknown, gymId: string) {
      const { announcementId, checkedGymName } = announcementSmsPayload.parse(payload);
      await smsDelivery.run(gymId, announcementId, checkedGymName);
    },
  };
}
export type AnnouncementsService = ReturnType<typeof createAnnouncementsService>;
let configured: AnnouncementsService | undefined;
export function configureAnnouncements(service: AnnouncementsService) { configured = service; }
export function announcementService(): AnnouncementsService {
  const unavailable = (): never => { throw new AppError('unavailable', 'Announcement delivery is not configured'); };
  return configured ?? { ...createAnnouncementHistory(), preview: unavailable, test: unavailable, testSms: unavailable, send: unavailable, run: unavailable, runSms: unavailable };
}
