// SPDX-License-Identifier: AGPL-3.0-only
import { accountContracts, changeOwnLanguageSchema, changePasswordSchema, requestEmailChangeSchema, type AccountSummary } from '@plaingym/shared/contracts';
import { parseResponse } from '../../lib/response.js';
import { readRefusal } from '../../lib/api.js';

/** The signed-in login's account summary, cached per login. */
export const accountKey = (userId: string) => ['account', userId] as const;
/** A refused account request, with the API's error code and field details when it sent them. */
export class AccountRequestError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly details?: Readonly<Record<string, readonly string[]>>) { super('Account request failed'); }
}
async function failure(response: Response) {
  const refusal = await readRefusal(response);
  const body = (refusal.body ?? null) as { error?: { code?: string; details?: Record<string, string[]> } } | null;
  return new AccountRequestError(response.status, body?.error?.code, body?.error?.details);
}
export function createAccountClient(fetcher: typeof fetch = (...args) => fetch(...args)) {
  return {
    async summary(): Promise<AccountSummary> {
      const response = await fetcher(accountContracts.get.path, { credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (!response.ok) throw await failure(response);
      return parseResponse(accountContracts.get.response, await response.json()).data;
    },
    /** `currentPassword` proves the login where the account's `emailChangeProof` is `password`. */
    async requestEmailChange(newEmail: string, currentPassword?: string) {
      const body = requestEmailChangeSchema.parse(currentPassword ? { newEmail, currentPassword } : { newEmail });
      const response = await fetcher(accountContracts.requestEmailChange.path, { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw await failure(response);
      return parseResponse(accountContracts.requestEmailChange.response, await response.json()).data;
    },
    async changePassword(currentPassword: string, newPassword: string) {
      const response = await fetcher(accountContracts.changePassword.path, { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(changePasswordSchema.parse({ currentPassword, newPassword })) });
      if (!response.ok) throw await failure(response);
      parseResponse(accountContracts.changePassword.response, await response.json());
    },
    /** Saves a staff user's own language for the admin; null follows the gym's. */
    async changeLanguage(language: string | null) {
      const response = await fetcher(accountContracts.changeLanguage.path, { method: 'PUT', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(changeOwnLanguageSchema.parse({ language })) });
      if (!response.ok) throw await failure(response);
      return parseResponse(accountContracts.changeLanguage.response, await response.json()).data;
    },
  };
}
export type AccountClient = ReturnType<typeof createAccountClient>;
