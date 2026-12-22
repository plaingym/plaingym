// SPDX-License-Identifier: AGPL-3.0-only
// Credentials holders send in: the staff user's own and the review list (staff session), and the words for each outcome.
import * as c from '@plaingym/shared/contracts';
import { ApiError, refusalError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { memberRequest } from '../members/api.js';
import { RefusedProof } from './proofs.js';

type Values = Record<string, string | number>;
export const submissionsText = (key: string, values?: Values) => t('credentials/submissions:' + key, values);
const id = (value: string) => encodeURIComponent(value);

/** What a holder typed, and the prepared file when the type takes one. */
export interface SubmissionInput {
  typeId: string; number: string; issuedOn: string; expiresOn: string;
  file: { blob: Blob; name: string } | null;
}
/** The form a submission goes as: blank fields are left out, so the server reads them as none. */
export function submissionForm(input: SubmissionInput, extra: Record<string, string> = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ ...extra, typeId: input.typeId, number: input.number.trim(), issuedOn: input.issuedOn, expiresOn: input.expiresOn }))
    if (value) form.set(name, value);
  if (input.file) form.set('file', input.file.blob, input.file.name);
  return form;
}

export function createSubmissionClient(request: typeof memberRequest = memberRequest, send: typeof fetch = (...args) => fetch(...args)) {
  return {
    async own(signal?: AbortSignal) {
      return (await request(c.ownCredentialsResponseSchema, '/api/credentials/own', 'GET', undefined, signal)).data;
    },
    async submitOwn(input: SubmissionInput) {
      const response = await send('/api/credentials/own/submissions', { method: 'POST', body: submissionForm(input), credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw await refusalError(response, response.status === 409 ? 'conflict' : 'request_failed');
      return parseResponse(c.ownCredentialSubmissionResponseSchema, await response.json()).data;
    },
    async list(signal?: AbortSignal) {
      return request(c.credentialSubmissionListResponseSchema, '/api/credentials/submissions', 'GET', undefined, signal);
    },
    async approve(record: c.CredentialRecord) {
      return (await request(c.credentialRecordResponseSchema, `/api/credentials/submissions/${id(record.id)}/approve`, 'POST', { revision: record.revision })).data;
    },
    async reject(record: c.CredentialRecord, reason: string) {
      return (await request(c.credentialRecordResponseSchema, `/api/credentials/submissions/${id(record.id)}/reject`, 'POST',
        c.rejectCredentialSubmissionRequestSchema.parse({ revision: record.revision, reason }))).data;
    },
    async updateType(type: c.CredentialType, allowsSelfSubmission: boolean) {
      return (await request(c.credentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}/submissions`, 'PUT',
        c.updateCredentialTypeSubmissionsRequestSchema.parse({ revision: type.revision, allowsSelfSubmission }))).data;
    },
  };
}
export const submissionClient = createSubmissionClient();
export type SubmissionClient = ReturnType<typeof createSubmissionClient>;

/** The credential a reminder email's link names (`?type=`, and `?member=` on the portal), whose form opens once loaded. */
export interface LinkedCredential { readonly typeId: string; readonly memberId: string | null }
export function linkedCredential(search: string): LinkedCredential | null {
  const params = new URLSearchParams(search), typeId = params.get('type');
  return typeId ? { typeId, memberId: params.get('member') } : null;
}
function stripQuery(pathname: string, search: string, hash: string, names: readonly string[]): string | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  let changed = false;
  for (const name of names) if (params.has(name)) { params.delete(name); changed = true; }
  if (!changed) return null;
  const query = params.toString();
  const fragment = hash ? (hash.startsWith('#') ? hash : '#' + hash) : '';
  return pathname + (query ? '?' + query : '') + fragment;
}
/** Removes the reminder link's query parameters from history once read so reloading or Back does not reopen the form. */
export function clearLinkedQuery(names: readonly string[], router?: {
  readonly state: { readonly location: { readonly pathname: string; readonly searchStr: string; readonly hash: string } };
  readonly history: { replace(path: string): void };
}): void {
  const cleanWindow = stripQuery(window.location.pathname, window.location.search, window.location.hash, names);
  if (cleanWindow !== null) window.history.replaceState(window.history.state, '', cleanWindow);
  const loc = router?.state.location;
  const cleanRouter = loc ? stripQuery(loc.pathname, loc.searchStr, loc.hash, names) : null;
  if (cleanRouter !== null) router!.history.replace(cleanRouter);
}
/** The linked credential among a holder's, while it can still be sent in; null otherwise. */
export function linkedSubmission<T extends c.OwnCredential>(credentials: readonly T[], linked: LinkedCredential): T | null {
  return credentials.find(credential => credential.type.id === linked.typeId && credential.canSubmit) ?? null;
}

const reasons = ['no_submission', 'pending', 'held', 'proof_required', 'no_proof', 'expiry_required', 'no_expiry', 'dates', 'holder', 'too_large', 'file_type', 'busy', 'too_slow'];
/** What went wrong sending a credential in, in words. */
export function submissionFailure(error: unknown) {
  if (error instanceof RefusedProof) return error.message;
  if (error instanceof ApiError) {
    const reason = error.reason.find(value => reasons.includes(value));
    if (reason) return submissionsText('reason.' + reason);
    if (error.status === 403) return submissionsText('forbidden');
  }
  return submissionsText('failed');
}
