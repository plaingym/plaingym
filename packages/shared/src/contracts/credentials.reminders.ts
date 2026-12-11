// SPDX-License-Identifier: AGPL-3.0-only
// Expiry reminders per credential type and the gym's weekly staff digest: the two option routes.
import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { credentialSettingsResponseSchema, credentialTypeResponseSchema } from './credentials.js';
import type { EndpointContract } from './definition.js';

/** At most five different reminder days, each 1 to 365 days before expiry; the server keeps them largest first. */
export const credentialReminderDaysSchema = z.array(z.int().min(1).max(365)).max(5)
  .refine(days => new Set(days).size === days.length, 'Each reminder day once');
export const updateCredentialRemindersRequestSchema = z.strictObject({
  revision: revisionSchema, reminderDays: credentialReminderDaysSchema, remindOnDay: z.boolean(),
});
/** `revision` is the settings' own: 0 before the gym saves any credential option. */
export const updateCredentialDigestRequestSchema = z.strictObject({ revision: z.int32().nonnegative(), staffDigest: z.boolean() });

const setup = { kind: 'staff', capability: 'settings.manage' } as const;
export const credentialRemindersContracts = {
  updateReminders: { method: 'patch', path: '/api/credentials/types/{typeId}/reminders', permission: setup,
    description: 'Reminder days before expiry and the reminder on the day. Refused (`invalid_request`) for a restricted type, which '
      + 'sends no email (reason `restricted`), and for a type that does not expire (reason `not_expiring`). A restricted type needs '
      + '`credentials.restricted` too; without it it reads as not found.',
    params: z.strictObject({ typeId: idSchema }), body: updateCredentialRemindersRequestSchema, response: credentialTypeResponseSchema },
  updateDigest: { method: 'patch', path: '/api/credentials/settings/digest', permission: setup,
    description: 'The weekly staff digest, emailed on Monday morning in the gym\'s time zone to staff who manage credentials.',
    body: updateCredentialDigestRequestSchema, response: credentialSettingsResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type UpdateCredentialRemindersRequest = z.input<typeof updateCredentialRemindersRequestSchema>;
export type UpdateCredentialDigestRequest = z.input<typeof updateCredentialDigestRequestSchema>;
