// SPDX-License-Identifier: AGPL-3.0-only
// The one-time notices about a login's password: a job queued in the transaction that settles the login, and its sender.
import { eq } from 'drizzle-orm';
import { authUser, databaseCode, forGym, writeAudit } from '@plaingym/db';
import { systemDatabase } from '@plaingym/db/client';
import type { Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { withLocale } from '../../core/language.js';
import { logError, logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import { renderPasswordAddedNotice, renderPasswordKeptNotice, renderPasswordRemovedNotice, renderPasswordSetByStaffNotice } from '../../emails/staff/account.js';
import { createEmailDeliveries } from '../email/index.js';
import { withJobSavepoint, type Jobs, type JobTransaction } from '../jobs/index.js';
import type { EmailChangeMail } from './email-change.js';
import { isErasedAddress } from './erased-login.js';
import { createSignInRecipientReader } from './recipient-locale.js';

export const passwordNoticeJob = 'auth.password_notice';
/**
 * What happened to the login's password: its first login link `removed` it or `kept` it (`settleUnverifiedLogin`), or a first
 * password joined a login whose address was already proved, `added` by an accepted invitation or `set_by_staff` in a reset.
 */
const outcomes = ['removed', 'kept', 'added', 'set_by_staff'] as const;
export type PasswordNoticeOutcome = typeof outcomes[number];
/** The gym is the job's own, and the address is read when the notice is sent, so no job row or backup of it holds one. */
const noticePayload = z.object({ userId: idSchema, outcome: z.enum(outcomes) });
/** Queues one notice with the caller's transaction. It never throws: what settled the login matters more than its notice. */
export type PasswordNoticeQueue = (transaction: JobTransaction, notice: { userId: string; outcome: PasswordNoticeOutcome }) => Promise<void>;

/**
 * The notice commits with the change it is about, so a restart can't lose it, and one that can't be queued takes back only
 * itself and is logged. Its attempts span about half an hour of a failing mail server.
 */
export function createPasswordNoticeQueue(jobs: Pick<Jobs, 'enqueue'>): PasswordNoticeQueue {
  return async (transaction, { userId, outcome }) => {
    const { gymId } = transaction;
    try {
      await withJobSavepoint(transaction, nested => jobs.enqueue(passwordNoticeJob, { userId, outcome }, { gymId, timezone: 'UTC', maxAttempts: 12 }, nested));
    } catch (error) { logError('auth.password_notice_not_queued', { gymId, outcome }, error); }
  };
}

export interface PasswordNoticeOptions {
  /** The gym's mail, as the email change takes it. Only asked while the gym has email. */
  mail: EmailChangeMail;
  smtpConfigured(gymId: string): Promise<boolean>;
  /** Whether the gym has password sign-in now, so staff there can set a new password. */
  passwordLogin(gymId: string): Promise<boolean>;
  database?: typeof systemDatabase;
  scope?: typeof forGym;
}
/** What the audit log records once a notice was sent. Nothing reads it back; a removal has its own row already. */
const audited: Partial<Record<PasswordNoticeOutcome, string>> = {
  kept: 'auth.password_kept_notice_sent', added: 'auth.password_added_notice_sent', set_by_staff: 'auth.password_added_notice_sent',
};
type Skip = 'no_email' | 'no_login' | 'suppressed' | 'unknown_outcome';

/**
 * Sends a queued notice through the gym's mail, in the login's own language, to the address the login has then. It says what
 * was done, never what the password is. The job's ID is the delivery key, so its retries send at most one email: a send whose
 * outcome is unknown isn't tried again. Without email the job ends, since no retry would help.
 */
export function createPasswordNotices(options: PasswordNoticeOptions) {
  const database = options.database ?? systemDatabase, scope = options.scope ?? forGym;
  const recipientFor = createSignInRecipientReader(database);
  return {
    async send(payload: unknown, job: { gymId: string; jobId: string; clock: Clock }): Promise<void> {
      const { userId, outcome } = noticePayload.parse(payload), { gymId, jobId, clock } = job;
      const skipped = (reason: Skip) => logInfo('auth.password_notice_skipped', { gymId, outcome, reason });
      if (!await options.smtpConfigured(gymId)) { skipped('no_email'); return; }
      const [login] = await database().select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId));
      if (!login || isErasedAddress(login.email)) { skipped('no_login'); return; }
      const [prepared, recipient, passwordLogin] = await Promise.all([options.mail(gymId), recipientFor(gymId, login.email), options.passwordLogin(gymId)]);
      const { gymName, t } = prepared;
      const message = withLocale(recipient.locale, () => {
        switch (outcome) {
          case 'removed': return renderPasswordRemovedNotice(gymName, passwordLogin, t);
          case 'kept': return renderPasswordKeptNotice(gymName, passwordLogin, t);
          case 'added': return renderPasswordAddedNotice(gymName, t);
          case 'set_by_staff': return renderPasswordSetByStaffNotice(gymName, t);
        }
      });
      const deliveries = createEmailDeliveries({ scope, clock });
      const result = await deliveries.send(gymId, `${passwordNoticeJob}:${jobId}`, prepared.email, { to: login.email, ...message });
      if (result.status === 'suppressed') { skipped('suppressed'); return; }
      if (result.status === 'skipped' && result.state === 'unknown') { skipped('unknown_outcome'); return; }
      const action = audited[outcome];
      if (!action) return;
      try {
        // The job's ID again, so a run after the row was written adds no second one.
        await scope(gymId, tx => writeAudit(tx, { id: jobId, gymId, actorKind: 'system', action, targetType: 'user', targetId: userId, occurredAt: clock.now() }));
      } catch (error) { if (databaseCode(error) !== '23505') throw error; }
    },
  };
}
export type PasswordNotices = ReturnType<typeof createPasswordNotices>;

/** In the notices lane, apart from the gym's other jobs, so a slow mail server never holds them up. The runtime registers it. */
export function createPasswordNoticeJobs(notices: PasswordNotices): readonly JobRegistration[] {
  return [{ id: passwordNoticeJob, lane: 'notices', async handler(payload, context) { await notices.send(payload, context); } }];
}
