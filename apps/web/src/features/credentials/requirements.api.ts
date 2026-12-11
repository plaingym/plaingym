// SPDX-License-Identifier: AGPL-3.0-only
// Reading a credential requirement's refusal from an error response, for the clients of the screens it refuses.
import * as c from '@plaingym/shared/contracts';
import { ApiError } from '../../lib/api.js';

export type RequirementRefusal = NonNullable<ReturnType<typeof c.credentialRequirementRefusalOf>>;

/** A requirement's refusal in an error response body (`{ error: { details } }`); null for any other answer. */
export function requirementRefusalIn(body: unknown): RequirementRefusal | null {
  const error = typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  return c.credentialRequirementRefusalOf(typeof error === 'object' && error !== null && 'details' in error ? error.details : undefined);
}
/** A parsed request with the override reason only when staff gave one: the typed client takes no `undefined` field. */
export function withOverrideReason<T extends { overrideReason?: string | undefined }>(body: T, reason: string): Omit<T, 'overrideReason'> & { overrideReason?: string } {
  const rest: { overrideReason?: string | undefined } = { ...body };
  delete rest.overrideReason;
  return (reason ? { ...rest, overrideReason: reason } : rest) as Omit<T, 'overrideReason'> & { overrideReason?: string };
}
/** A refused request whose refusal staff may override with a reason. */
export class CredentialRequirementError extends ApiError {
  constructor(readonly refusal: RequirementRefusal) { super(409, 'conflict', [c.credentialRequirementRefusal]); }
}
/** The requirement error a 409 response carries, read without consuming it; null for any other response. */
export async function requirementErrorOf(response: Response): Promise<CredentialRequirementError | null> {
  if (response.status !== 409) return null;
  const refusal = requirementRefusalIn(await response.clone().json().catch(() => undefined));
  return refusal ? new CredentialRequirementError(refusal) : null;
}
