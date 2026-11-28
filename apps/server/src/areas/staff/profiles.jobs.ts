// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import type { StaffInvitationService } from './profiles.invitations.js';
import { configuredStaffInvitations } from './profiles.routes.js';

/** The daily run of the once-only leftover staff password cleanup; after its first run in a gym it removes nothing. */
export function createLeftoverPasswordJob(invitations: () => StaffInvitationService | undefined = configuredStaffInvitations): JobRegistration {
  return { id: 'staff.leftover_passwords', cron: '47 3 * * *', async handler(_payload, context) {
    const service = invitations();
    if (!service) throw new Error('Staff password cleanup is not configured');
    await service.removeLeftoverStaffPasswords(context.gymId, context.clock);
  } };
}
export const jobs: readonly JobRegistration[] = [createLeftoverPasswordJob()];
