// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { credentialTypeResponseSchema } from './credentials.js';
import type { EndpointContract } from './definition.js';

/** The longest grace period a type's check-in requirement may give, in days. */
export const credentialCheckinGraceLimit = 365;
/** The grace period a type's check-in requirement starts with. */
export const credentialCheckinGraceDefault = 14;

/**
 * A type's check-in requirement: off by default. On, an active member who doesn't hold the type is sent to the front
 * desk by the kiosk once its grace period has passed, and staff check-in asks for a reason. Grace counts from the day
 * after the member's latest record expired, or, for a member who never held it, from the later of the day the
 * requirement turned on and the day they joined; every day is the gym's.
 */
export const credentialTypeCheckinRequestSchema = z.strictObject({
  revision: revisionSchema, requiredToCheckIn: z.boolean(), checkInGraceDays: z.int().min(0).max(credentialCheckinGraceLimit),
});

export const credentialCheckinContracts = {
  setTypeCheckin: { method: 'put', path: '/api/credentials/types/{typeId}/checkin', permission: { kind: 'staff', capability: 'settings.manage' },
    description: 'Only types that hold members take the requirement. A restricted type needs `credentials.restricted` too; without it it reads as not found.',
    params: z.strictObject({ typeId: idSchema }), body: credentialTypeCheckinRequestSchema, response: credentialTypeResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type CredentialTypeCheckinRequest = z.input<typeof credentialTypeCheckinRequestSchema>;
