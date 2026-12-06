// SPDX-License-Identifier: AGPL-3.0-only
import type { EnsureCaughtUp } from '../../core/audit-catchup.js';
import type { JobRegistration } from '../../core/registry.js';
import { ensureCaughtUp } from '../health/audit-catchup.steps.js';
import type { StaffInvitationService } from './profiles.invitations.js';
import { configuredStaffInvitations } from './profiles.routes.js';

/** The daily run of the once-only leftover staff password cleanup; after its first run in a gym it removes nothing. */
export function createLeftoverPasswordJob(invitations: () => StaffInvitationService | undefined = configuredStaffInvitations,
  caughtUp: EnsureCaughtUp = ensureCaughtUp): JobRegistration {
  return { id: 'staff.leftover_passwords', cron: '47 3 * * *', async handler(_payload, context) {
    await caughtUp(context.gymId);
    const service = invitations();
    if (!service) throw new Error('Staff password cleanup is not configured');
    await service.removeLeftoverStaffPasswords(context.gymId, context.clock);
  } };
}
export const jobs: readonly JobRegistration[] = [createLeftoverPasswordJob()];
