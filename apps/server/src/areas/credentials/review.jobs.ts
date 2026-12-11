// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import type { CredentialReviewNotices } from './review.notices.js';
import { reviewNoticeJob } from './review.js';

let configured: CredentialReviewNotices | undefined;
/** The runtime passes the notices it composes with the gym's mailer and the staff login lookup. */
export function configureCredentialReviewNotices(notices: CredentialReviewNotices) { configured = notices; }
export function createCredentialReviewJobs(read: () => CredentialReviewNotices | undefined = () => configured): readonly JobRegistration[] {
  return [
    // In the notices lane, apart from the gym's other jobs, so a slow mailer or a retry never holds them up.
    { id: reviewNoticeJob, lane: 'notices', async handler(payload, context) {
      const notices = read();
      if (!notices) throw new Error('Credential review notices are not configured');
      await notices.send(context.gymId, payload);
    } },
  ];
}
export const jobs = createCredentialReviewJobs();
