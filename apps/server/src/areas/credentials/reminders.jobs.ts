// SPDX-License-Identifier: AGPL-3.0-only
// The credential notice jobs: the daily reminder scan, each reminder's send, and the weekly staff digest. The scan and
// the digest are per-gym schedules, so the jobs table's schedule cursors catch up a run missed across a restart.
import { forGym } from '@plaingym/db';
import type { JobRegistration } from '../../core/registry.js';
import { createCredentialDigest, credentialDigestCron, credentialDigestJob, digestOn, type CredentialDigest } from './digest.js';
import { anyReminders, createCredentialReminders, credentialReminderJob, type CredentialNoticeOptions, type CredentialReminders } from './reminders.js';

export const credentialReminderScanJob = 'credentials.reminders.scan';
/** Every day at 08:20 in the gym's zone; the scan judges the gym's calendar day, not the job's time. */
export const credentialReminderCron = '20 8 * * *';

interface CredentialNotices { reminders: CredentialReminders; digest: CredentialDigest }
let configured: CredentialNotices | undefined;
/** The runtime gives the email pieces once; until then a gym with nothing turned on runs these jobs as no-ops. */
export function configureCredentialNotices(options: CredentialNoticeOptions) {
  configured = { reminders: createCredentialReminders(options), digest: createCredentialDigest(options) };
}

export function createCredentialNoticeJobs(read: () => CredentialNotices | undefined = () => configured,
  scope: typeof forGym = forGym): readonly JobRegistration[] {
  const notConfigured = () => new Error('Credential notices are not configured');
  return [
    { id: credentialReminderScanJob, cron: credentialReminderCron, lane: 'batch', async handler(_payload, context) {
      const notices = read();
      if (notices) await notices.reminders.remind(context.gymId);
      else if (await anyReminders(context.gymId, scope)) throw notConfigured();
    } },
    { id: credentialReminderJob, lane: 'notices', async handler(payload, context) {
      const notices = read();
      if (!notices) throw notConfigured();
      await notices.reminders.send(payload, context);
    } },
    { id: credentialDigestJob, cron: credentialDigestCron, lane: 'notices', async handler(_payload, context) {
      const notices = read();
      if (notices) await notices.digest.send(context.gymId);
      else if (await scope(context.gymId, digestOn)) throw notConfigured();
    } },
  ];
}
export const jobs = createCredentialNoticeJobs();
