// SPDX-License-Identifier: AGPL-3.0-only
// The email a holder gets once staff review their submission: approved, or rejected with the reason. It goes through the
// gym's SMTP (or the runtime's mailer) in the holder's own language, to a member's address as every member notice reads
// it (opted-out and undeliverable addresses skipped), or to a staff user's login address. One per record: the delivery
// key keeps an accepted notice from going again.
import { and, eq, inArray } from 'drizzle-orm';
import { credentialRecords, credentialTypes, forGym, members, staffProfiles } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { logInfo } from '../../core/log.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { renderCredentialApproved, renderCredentialRejected } from '../../emails/credentials/submissions.js';
import { createEmailDeliveries, DeliveryError, SmtpEmail, type Email } from '../../infra/email/index.js';
import { logEmailSuppression } from '../../infra/email/member.js';
import { readMemberNoticeEmails } from '../bookings/bookings.recipients.js';
import { createGymSettingsAccessor, createSettingsService } from '../settings/settings.js';
import { createSmtpResolver } from '../settings/smtp.js';
import { reviewNoticeKey } from './review.js';

// Read from stored jobs: a newer release may add keys, which this one ignores after a rollback.
export const reviewNoticePayload = z.object({ recordId: idSchema });

export interface CredentialNoticeOptions {
  scope?: typeof forGym; clock?: Clock; settings?: GymSettingsAccessor;
  /** The gym's mailer: its SMTP (`credentialMailer`), or the demo outbox; null when the gym has none. */
  mailer(gymId: string): Promise<Email | null>;
  /** A staff user's login address in the gym, or null; the notice to an unlinked staff profile goes there. */
  staffEmail(gymId: string, userId: string): Promise<string | null>;
}
/** Ordinary mail resolves the gym's own SMTP settings. */
export function credentialMailer(options: Parameters<typeof createSmtpResolver>[0]): (gymId: string) => Promise<Email | null> {
  const smtp = createSmtpResolver(options);
  return async gymId => { const config = await smtp.config(gymId); return config ? new SmtpEmail(config) : null; };
}

type Skip = 'not_reviewed' | 'no_mailer' | 'no_recipient' | 'emails_off' | 'changed';
export function createCredentialReviewNotices(options: CredentialNoticeOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope }), deliveries = createEmailDeliveries({ scope, clock });
  const skipped = (gymId: string, recordId: string, reason: Skip) => logInfo('credentials.review_notice_skipped', { gymId, recordId, reason });
  /** A reviewed submission (approved or rejected) and its type; a staff-recorded record or one changed back is not one. */
  async function load(gymId: string, recordId: string) {
    return scope(gymId, async tx => {
      const [row] = await tx.select({ record: credentialRecords, typeName: credentialTypes.name }).from(credentialRecords)
        .innerJoin(credentialTypes, eq(credentialTypes.id, credentialRecords.typeId))
        .where(and(eq(credentialRecords.id, recordId), inArray(credentialRecords.status, ['current', 'rejected'])));
      if (!row?.record.submittedBy || (row.record.status === 'current' && !row.record.verifiedAt)) return undefined;
      return row;
    });
  }
  /** Who reads it: a member's notice address and language, or an unlinked staff profile's login address and language. */
  async function recipient(gymId: string, record: { memberId: string | null; staffProfileId: string | null }) {
    if (record.memberId) {
      const [person] = await scope(gymId, tx => readMemberNoticeEmails(tx, gymId, [record.memberId!]));
      return person ? { address: person.address, language: person.language, name: `${person.firstName} ${person.lastName}`, member: true } : null;
    }
    const [profile] = await scope(gymId, tx => tx.select({ userId: staffProfiles.userId, name: staffProfiles.displayName, language: staffProfiles.language })
      .from(staffProfiles).where(eq(staffProfiles.id, record.staffProfileId!)));
    const address = profile?.userId ? await options.staffEmail(gymId, profile.userId) : null;
    return address && profile ? { address, language: profile.language, name: profile.name, member: false } : null;
  }
  return {
    async send(gymId: string, payload: unknown) {
      const { recordId } = reviewNoticePayload.parse(payload);
      const first = await load(gymId, recordId);
      if (!first) { skipped(gymId, recordId, 'not_reviewed'); return; }
      const to = await recipient(gymId, first.record);
      if (!to) { skipped(gymId, recordId, 'no_recipient'); return; }
      if (to.member && !(await settings.get(gymId)).memberEmailsEnabled) { skipped(gymId, recordId, 'emails_off'); return; }
      const email = await options.mailer(gymId);
      if (!email) { skipped(gymId, recordId, 'no_mailer'); return; }
      const gymName = (await createSettingsService({ scope }).get(gymId)).name;
      // Right before the provider call: the record still reviewed the same way, and the address still the one reserved.
      const guarded: Email = { async sendEmail() {
        let message: Awaited<ReturnType<typeof renderCredentialApproved>>;
        try {
          const latest = await load(gymId, recordId), current = latest && await recipient(gymId, latest.record);
          if (!latest || latest.record.status !== first.record.status || !current || current.address !== to.address) {
            skipped(gymId, recordId, 'changed');
            return { status: 'suppressed', reason: 'opt_out' } as const;
          }
          if (current.member && !(await settings.get(gymId)).memberEmailsEnabled) {
            logEmailSuppression({ event: 'email.suppressed', gymId, memberId: latest.record.memberId!, reason: 'disabled' });
            return { status: 'suppressed', reason: 'disabled' } as const;
          }
          const locale = personLocale(current.language, await scope(gymId, tx => readGymLocale(tx, gymId)));
          const holderName = latest.record.memberId
            ? await scope(gymId, async tx => {
              const [member] = await tx.select({ firstName: members.firstName, lastName: members.lastName }).from(members)
                .where(eq(members.id, latest.record.memberId!));
              return member ? `${member.firstName} ${member.lastName}` : current.name;
            })
            : current.name;
          const notice = { gymName, typeName: latest.typeName, holderName };
          message = await withLocale(locale, () => latest.record.status === 'current'
            ? renderCredentialApproved({ ...notice, expiresOn: latest.record.expiresOn })
            : renderCredentialRejected({ ...notice, reason: latest.record.rejectionReason ?? '' }));
        } catch (cause) { throw new DeliveryError('not_accepted', 'Credential review notice could not be prepared', { cause }); }
        return email.sendEmail({ to: to.address, ...message });
      } };
      await deliveries.send(gymId, reviewNoticeKey(recordId), guarded, { to: to.address, subject: first.typeName, text: '', html: '' });
    },
  };
}
export type CredentialReviewNotices = ReturnType<typeof createCredentialReviewNotices>;
