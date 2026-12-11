// SPDX-License-Identifier: AGPL-3.0-only
// Test-only: answers the credential warnings read with the given warnings, and records each request's holders.
import { vi } from 'vitest';
import type { CredentialWarning, CredentialWarningsRequest } from '@plaingym/shared/contracts';

const uuid = (value: number) => '019a0af0-9c00-7000-8000-' + String(value).padStart(12, '0');

/** A warning of one holder: `missing` by default, on a type named "Safeguarding course" unless given. */
export function warning(holder: 'member' | 'staff', holderId: string, values: Partial<CredentialWarning> = {}): CredentialWarning {
  return { holder, holderId, typeId: uuid(900), typeName: 'Safeguarding course', state: 'missing', expiresOn: null, ...values };
}

/**
 * Stubs `fetch` for `POST /api/credentials/warnings`: each answer holds the given warnings of the holders the request
 * names. Every other request goes to the `fetch` that was there before. Restore with `vi.unstubAllGlobals()`.
 */
export function stubWarnings(warnings: readonly CredentialWarning[]) {
  const requests: CredentialWarningsRequest[] = [], previous = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith('/api/credentials/warnings')) return previous(input, init);
    const body = JSON.parse(String(init?.body)) as { memberIds: string[]; staffProfileIds: string[] };
    requests.push(body);
    const named = warnings.filter(item => (item.holder === 'member' ? body.memberIds : body.staffProfileIds).includes(item.holderId));
    return new Response(JSON.stringify({ data: { today: '2026-03-09', warnings: named } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return { requests };
}
