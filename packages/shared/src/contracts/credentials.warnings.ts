// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { dateSchema, idSchema, revisionSchema } from './common.js';
import { credentialTypeResponseSchema } from './credentials.js';
import type { EndpointContract } from './definition.js';

/** How many members, and how many staff profiles, one warnings read may name. */
export const credentialWarningHolderLimit = 500;
const holderIds = z.array(idSchema).max(credentialWarningHolderLimit).default([]);

/** A type's warn option: off by default; on, staff see a badge where they act on a holder who lacks it or whose record runs out. */
export const credentialTypeWarnRequestSchema = z.strictObject({ revision: revisionSchema, warn: z.boolean() });
/** The holders a screen shows; each is read once, so one request serves the whole screen. */
export const credentialWarningsRequestSchema = z.strictObject({ memberIds: holderIds, staffProfileIds: holderIds });
/** The standings that warn: not held (`expired`, `pending`, `missing`) or running out (`expiring`). */
export const credentialWarningStates = ['expiring', 'expired', 'pending', 'missing'] as const;
export const credentialWarningSchema = z.strictObject({
  holder: z.enum(['member', 'staff']), holderId: idSchema, typeId: idSchema, typeName: z.string(),
  state: z.enum(credentialWarningStates),
  /** The expiry of the record that decides the state; null when there is none or it never expires. */
  expiresOn: dateSchema.nullable(),
});
export const credentialWarningsResponseSchema = z.strictObject({ data: z.strictObject({
  /** The gym's calendar day the states are judged on. */
  today: dateSchema,
  /** Only types with warn on that aren't archived, and that the holder can hold; restricted ones only for `credentials.restricted`. */
  warnings: z.array(credentialWarningSchema),
}) });

export const credentialWarningsContracts = {
  setTypeWarn: { method: 'put', path: '/api/credentials/types/{typeId}/warn', permission: { kind: 'staff', capability: 'settings.manage' },
    description: 'A restricted type needs `credentials.restricted` too; without it it reads as not found.',
    params: z.strictObject({ typeId: idSchema }), body: credentialTypeWarnRequestSchema, response: credentialTypeResponseSchema },
  warnings: { method: 'post', path: '/api/credentials/warnings', permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'A read: the warnings of the named members and staff profiles. A holder not in the gym answers 404; an erased member has none.',
    body: credentialWarningsRequestSchema, response: credentialWarningsResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type CredentialTypeWarnRequest = z.input<typeof credentialTypeWarnRequestSchema>;
export type CredentialWarningsRequest = z.input<typeof credentialWarningsRequestSchema>;
export type CredentialWarning = z.infer<typeof credentialWarningSchema>;
export type CredentialWarnings = z.infer<typeof credentialWarningsResponseSchema>['data'];
