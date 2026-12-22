// SPDX-License-Identifier: AGPL-3.0-only
import { deferIfCutShort, type EnsureCaughtUp } from '../../core/audit-catchup.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import type { JobRegistration } from '../../core/registry.js';
import type { StaffInvitationService } from './profiles.invitations.js';
import { configuredStaffInvitations } from './profiles.routes.js';

/** The daily run of the once-only leftover staff password cleanup; after its first run in a gym it removes nothing. */
export function createLeftoverPasswordJob(invitations: () => StaffInvitationService | undefined = configuredStaffInvitations,
  caughtUp: EnsureCaughtUp = ensureCaughtUp): JobRegistration {
  return { id: 'staff.leftover_passwords', cron: '47 3 * * *', async handler(_payload, context) {
    // An earlier release's run may be known only from its audit row until the catch-up has set the marker.
    deferIfCutShort(await caughtUp(context.gymId));
    const service = invitations();
    if (!service) throw new Error('Staff password cleanup is not configured');
    await service.removeLeftoverStaffPasswords(context.gymId, context.clock);
  } };
}
export const jobs: readonly JobRegistration[] = [createLeftoverPasswordJob()];
