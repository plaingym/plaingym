// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { credentialProofRetentionSchema, credentialRecordResponseSchema, credentialTypeResponseSchema, ownCredentialNote } from './credentials.js';
import type { EndpointContract, RawEndpointContract } from './definition.js';

/**
 * The install's proof setting (`CREDENTIAL_PROOF_RETENTION`): `keep` and `delete-on-approval` are the retention a new
 * type starts with; `always-delete-on-approval` makes every type delete its proof once a record is approved.
 */
export const credentialProofInstallRetentions = ['keep', 'delete-on-approval', 'always-delete-on-approval'] as const;
export const credentialProofInstallRetentionSchema = z.enum(credentialProofInstallRetentions);
/** The file types a proof may be, checked by content on the server, and its largest size. */
export const credentialProofContentTypes = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'] as const;
export const credentialProofContentTypeSchema = z.enum(credentialProofContentTypes);
export const credentialProofMaxBytes = 10 * 1024 * 1024;

export const credentialProofOptionsSchema = z.strictObject({
  install: credentialProofInstallRetentionSchema,
  maxBytes: z.int().positive(),
  contentTypes: z.array(credentialProofContentTypeSchema),
});
export const credentialProofOptionsResponseSchema = z.strictObject({ data: credentialProofOptionsSchema });
/** A type's proof options. Under the install's forced mode `keep` is refused: every type deletes once approved. */
export const updateCredentialTypeProofsRequestSchema = z.strictObject({
  revision: revisionSchema, allowsProof: z.boolean(), proofRetention: credentialProofRetentionSchema,
});
/** The file, and the record's revision as a form field. */
export const uploadCredentialProofRequestSchema = z.strictObject({
  revision: z.coerce.number().pipe(revisionSchema),
  file: z.file().min(1).max(credentialProofMaxBytes).meta({ type: 'string', format: 'binary' }),
});
export const removeCredentialProofRequestSchema = z.strictObject({ revision: revisionSchema });

const recordParams = z.strictObject({ recordId: idSchema });
const binary = z.string().meta({ format: 'binary' });
export const credentialProofContracts = {
  options: { method: 'get', path: '/api/credentials/proof-options', permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'The install\'s proof setting, and the file types and size a proof may have.', response: credentialProofOptionsResponseSchema },
  updateTypeProofs: { method: 'put', path: '/api/credentials/types/{typeId}/proofs', permission: { kind: 'staff', capability: 'settings.manage' },
    description: 'Refused for a restricted type (reason `restricted`), and `keep` under the install\'s forced mode (reason `forced`). '
      + 'When the type deletes on approval, the files its approved records still hold are deleted.',
    params: z.strictObject({ typeId: idSchema }), body: updateCredentialTypeProofsRequestSchema, response: credentialTypeResponseSchema },
  uploadProof: { method: 'put', path: '/api/credentials/proofs/{recordId}', permission: { kind: 'staff', capability: 'credentials.manage' },
    description: 'A PNG, JPEG, WebP or PDF of at most 10 MiB, checked by content; replaces the record\'s file. Refused when the '
      + 'type takes no file (reason `no_proof`), and on a staff-recorded record of a type that deletes on approval (reason `retention`). '
      + `Changing the file of a current record ${ownCredentialNote}`,
    params: recordParams, contentType: 'multipart/form-data', body: uploadCredentialProofRequestSchema, response: credentialRecordResponseSchema },
  removeProof: { method: 'delete', path: '/api/credentials/proofs/{recordId}', permission: { kind: 'staff', capability: 'credentials.manage' },
    description: `Deletes the record's file and keeps the record. Removing the file of a current record ${ownCredentialNote}`,
    params: recordParams, body: removeCredentialProofRequestSchema, response: credentialRecordResponseSchema },
} as const satisfies Record<string, EndpointContract>;
/** The file itself, served to the gym's staff only, never through a public address. */
export const credentialProofFileContract = {
  method: 'get', path: '/api/credentials/proofs/{recordId}', permission: { kind: 'staff', capability: 'credentials.read' },
  params: recordParams,
  responses: { 200: { description: 'The record\'s proof file', content: Object.fromEntries(credentialProofContentTypes.map(type => [type, { schema: binary }])) } },
} as const satisfies RawEndpointContract;

export type CredentialProofInstallRetention = z.infer<typeof credentialProofInstallRetentionSchema>;
export type CredentialProofContentType = z.infer<typeof credentialProofContentTypeSchema>;
export type CredentialProofOptions = z.infer<typeof credentialProofOptionsSchema>;
export type UpdateCredentialTypeProofsRequest = z.input<typeof updateCredentialTypeProofsRequestSchema>;
