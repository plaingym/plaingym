// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { credentialCoachRequirementSchema, credentialStateSchema, credentialTypeResponseSchema } from './credentials.js';
import type { EndpointContract } from './definition.js';

/**
 * A type's promotion and coaching requirements, each off by default. `requiredForPromotion` (a type that holds members)
 * makes a member without it current not ready for any program's promotion. `requiredToCoach` (a type that holds staff)
 * refuses a coach without it current on every class (`all`) or on classes with one of `classTagIds` (`tags`). Tags
 * sent with another option are refused (400, reason `tags`) by the server, after it finds each tag is the gym's, so
 * another gym's tag always answers 404.
 */
export const credentialTypeRequirementsRequestSchema = z.strictObject({
  revision: revisionSchema, requiredForPromotion: z.boolean(), requiredToCoach: credentialCoachRequirementSchema,
  classTagIds: z.array(idSchema).max(100).default([]),
}).refine(value => value.requiredToCoach !== 'tags' || value.classTagIds.length > 0,
  { message: 'Choose at least one class tag', path: ['classTagIds'] })
  .refine(value => new Set(value.classTagIds).size === value.classTagIds.length, { message: 'Choose each tag once', path: ['classTagIds'] });

/**
 * A staff override's reason: optional on a promotion, a coach assignment and taking cover. Without it a change that a
 * credential requirement refuses answers `conflict` with reason `credential_requirement`; with it the change goes
 * through. A coach override's reason is in the audit; a promotion's and a visit's is kept on the promotion or the visit.
 */
export const credentialOverrideReasonSchema = z.string().trim().min(1, 'A reason is required').max(500);

/** The `details.reason` of a refusal by a credential requirement. */
export const credentialRequirementRefusal = 'credential_requirement';
/**
 * A refusal's other details: `typeNames` lists the unmet types the user may read; `unnamed` (`["true"]`) says another
 * unmet requirement is on a type the user may not read, which is never named.
 */
export interface CredentialRequirementRefusalDetails {
  readonly reason: readonly [typeof credentialRequirementRefusal];
  readonly typeNames: readonly string[];
  readonly unnamed?: readonly ['true'];
}
/** The details of an error response, read as a credential requirement's refusal; null for any other error. */
export function credentialRequirementRefusalOf(details: unknown): { typeNames: string[]; unnamed: boolean } | null {
  if (!details || typeof details !== 'object') return null;
  const value = details as Record<string, unknown>;
  if (!Array.isArray(value.reason) || value.reason[0] !== credentialRequirementRefusal) return null;
  const names = Array.isArray(value.typeNames) ? value.typeNames.filter((name): name is string => typeof name === 'string') : [];
  return { typeNames: names, unnamed: Array.isArray(value.unnamed) && value.unnamed[0] === 'true' };
}

/** How many sessions one coach lapse read may name. */
export const coachLapseSessionLimit = 200;
export const coachLapsesRequestSchema = z.strictObject({ sessionIds: z.array(idSchema).max(coachLapseSessionLimit) });
export const coachLapseSchema = z.strictObject({
  sessionId: idSchema, coachId: idSchema,
  /** The unmet types the reader may read, with the coach's standing on the class's day. */
  types: z.array(z.strictObject({ typeId: idSchema, typeName: z.string(), state: credentialStateSchema })),
  /** Whether an unmet requirement is on a type the reader may not read; it is never named. */
  unnamed: z.boolean(),
});
export const coachLapsesResponseSchema = z.strictObject({ data: z.strictObject({
  /** Only the named sessions that are scheduled, have a coach and whose coach doesn't meet a requirement on the class's day. */
  lapses: z.array(coachLapseSchema),
}) });

export const credentialRequirementsContracts = {
  setTypeRequirements: { method: 'put', path: '/api/credentials/types/{typeId}/requirements',
    permission: { kind: 'staff', capability: 'settings.manage' },
    description: 'A restricted type needs `credentials.restricted` too; without it it reads as not found. A promotion requirement needs a type that holds members, a coaching one a type that holds staff.',
    params: z.strictObject({ typeId: idSchema }), body: credentialTypeRequirementsRequestSchema, response: credentialTypeResponseSchema },
  coachLapses: { method: 'post', path: '/api/credentials/coach-lapses', permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'A read: the named classes whose coach does not meet a coaching requirement on the class\'s day. A session not in the gym answers 404.',
    body: coachLapsesRequestSchema, response: coachLapsesResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type CredentialTypeRequirementsRequest = z.input<typeof credentialTypeRequirementsRequestSchema>;
export type CoachLapsesRequest = z.input<typeof coachLapsesRequestSchema>;
export type CoachLapse = z.infer<typeof coachLapseSchema>;
