// SPDX-License-Identifier: AGPL-3.0-only
// Proof files: the install's setting, a type's proof options, and a record's file (uploaded, opened, removed).
import { useQuery } from '@tanstack/react-query';
import * as c from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { ApiError, refusalError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { memberRequest } from '../members/api.js';
import { prepareImage } from '../website/images.js';
import { credentialKeys } from './api.js';

type Values = Record<string, string | number>;
export const proofsText = (key: string, values?: Values) => t('credentials/proofs:' + key, values);
const id = (value: string) => encodeURIComponent(value);
/** Where staff open a record's file: the authorized route, never a public address. */
export const proofUrl = (recordId: string) => `/api/credentials/proofs/${id(recordId)}`;
export const proofAccept = c.credentialProofContentTypes.join(',');

export function createProofClient(request: typeof memberRequest = memberRequest, send: typeof fetch = (...args) => fetch(...args)) {
  return {
    async options(signal?: AbortSignal) {
      return (await request(c.credentialProofOptionsResponseSchema, '/api/credentials/proof-options', 'GET', undefined, signal)).data;
    },
    async updateType(type: c.CredentialType, body: Omit<c.UpdateCredentialTypeProofsRequest, 'revision'>) {
      return (await request(c.credentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}/proofs`, 'PUT',
        c.updateCredentialTypeProofsRequestSchema.parse({ ...body, revision: type.revision }))).data;
    },
    async remove(record: c.CredentialRecord) {
      return (await request(c.credentialRecordResponseSchema, proofUrl(record.id), 'DELETE', { revision: record.revision })).data;
    },
    /** Sends the prepared file with the record's revision; the server checks the file again. */
    async upload(record: c.CredentialRecord, file: Blob, name: string) {
      const form = new FormData();
      form.set('revision', String(record.revision)); form.set('file', file, name);
      const response = await send(proofUrl(record.id), { method: 'PUT', body: form, credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw await refusalError(response, response.status === 409 ? 'conflict' : 'request_failed');
      return parseResponse(c.credentialRecordResponseSchema, await response.json()).data;
    },
  };
}
export const proofClient = createProofClient();
export type ProofClient = ReturnType<typeof createProofClient>;

/** A file the browser refuses before sending, with the words to show. */
export class RefusedProof extends Error {}
/** A PDF goes as it is; a photo is redrawn as a JPEG, which drops its location and camera details. */
export async function prepareProof(file: File): Promise<{ blob: Blob; name: string }> {
  if (file.type === 'application/pdf') {
    if (file.size > c.credentialProofMaxBytes) throw new RefusedProof(proofsText('tooLarge'));
    return { blob: file, name: 'proof.pdf' };
  }
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new RefusedProof(proofsText('fileType'));
  let image;
  try { image = await prepareImage(file, 'photo', { size: 3000, maxBytes: c.credentialProofMaxBytes }); }
  catch { throw new RefusedProof(proofsText('imageInvalid')); }
  return { blob: new Blob([Uint8Array.from(atob(image.base64), char => char.charCodeAt(0))], { type: image.contentType }), name: 'proof.jpg' };
}

/** The install's proof setting, read once a screen needs it. */
export function useProofOptions(enabled: boolean, client: ProofClient = proofClient) {
  const gym = useBootstrap().data?.gym;
  return useQuery({ queryKey: [...credentialKeys.all(gym?.id ?? ''), 'proof-options'], enabled: enabled && Boolean(gym),
    staleTime: Infinity, queryFn: ({ signal }) => client.options(signal) });
}
/** The retention a type's records follow: the install's forced mode wins. */
export const effectiveRetention = (type: c.CredentialType, install: c.CredentialProofInstallRetention | undefined) =>
  install === 'always-delete-on-approval' ? 'delete_on_approval' : type.proofRetention;
/**
 * Whether staff may attach a file to a record of this type: the type takes files, and a current record (every record
 * staff add) keeps it. A record waiting for review may hold a file in either mode.
 */
export function staffAttaches(type: c.CredentialType, install: c.CredentialProofInstallRetention | undefined, status: c.CredentialRecordStatus = 'current') {
  if (!type.allowsProof || type.restricted || !install) return false;
  return status === 'pending' || (status === 'current' && effectiveRetention(type, install) === 'keep');
}

const reasons: Record<string, string> = { too_large: 'tooLarge', file_type: 'fileType', no_proof: 'noProof', retention: 'retention',
  closed: 'closed', forced: 'forced', restricted: 'restricted', revision_conflict: 'stale',
  own_credential: 'ownCredential', busy: 'busy', too_slow: 'tooSlow' };
/** What went wrong with a file or a type's proof options, in words. */
export function proofFailure(error: unknown) {
  if (error instanceof RefusedProof) return error.message;
  if (error instanceof ApiError) {
    const reason = error.reason.find(value => value in reasons);
    if (reason) return proofsText(reasons[reason]!);
    if (error.status === 404) return proofsText('notFound');
    if (error.status === 400) return proofsText('invalid');
  }
  return proofsText('failed');
}
