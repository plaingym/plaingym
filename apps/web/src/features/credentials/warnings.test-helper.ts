// SPDX-License-Identifier: AGPL-3.0-only
// Test-only: answers the credential warnings read with the given warnings, and records each request's holders.
import { vi } from 'vitest';
import type { CredentialType, CredentialWarning, CredentialWarningsRequest } from '@plaingym/shared/contracts';

const uuid = (value: number) => '019a0af0-9c00-7000-8000-' + String(value).padStart(12, '0');

/** A warning of one holder: `missing` by default, on a type named "Safeguarding course" unless given. */
export function warning(holder: 'member' | 'staff', holderId: string, values: Partial<CredentialWarning> = {}): CredentialWarning {
  return { holder, holderId, typeId: uuid(900), typeName: 'Safeguarding course', state: 'missing', expiresOn: null, ...values };
}

/** A credential type as the types list gives it: "Safeguarding course" for members, warnings on unless given. */
export function warningType(values: Partial<CredentialType> = {}): CredentialType {
  return { id: uuid(900), name: 'Safeguarding course', holders: 'members', hasNumber: false, expires: true, validityMonths: 12,
    restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: true,
    requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
    classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 1, inUse: false, ...values };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * Stubs `fetch` for `POST /api/credentials/warnings`: each answer holds the given warnings of the holders the request
 * names, and a request naming a holder in `missing` answers 404 as the server does. `GET /api/credentials/types` answers
 * `types` (one type with warnings on unless given). Every other request goes to the `fetch` that was there before.
 * Restore with `vi.unstubAllGlobals()`.
 */
export function stubWarnings(warnings: readonly CredentialWarning[], options: { types?: readonly CredentialType[]; missing?: readonly string[] } = {}) {
  const requests: CredentialWarningsRequest[] = [], typeReads: string[] = [], previous = globalThis.fetch;
  const types = options.types ?? [warningType()], missing = new Set(options.missing ?? []);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, path = url.split('?')[0]!;
    if (path.endsWith('/api/credentials/types') && (init?.method ?? 'GET') === 'GET') { typeReads.push(url); return json({ data: types }); }
    if (!path.endsWith('/api/credentials/warnings')) return previous(input, init);
    const body = JSON.parse(String(init?.body)) as { memberIds: string[]; staffProfileIds: string[] };
    requests.push(body);
    if ([...body.memberIds, ...body.staffProfileIds].some(id => missing.has(id))) {
      return json({ error: { code: 'not_found', message: 'Holder not found' } }, 404);
    }
    const named = warnings.filter(item => (item.holder === 'member' ? body.memberIds : body.staffProfileIds).includes(item.holderId));
    return json({ data: { today: '2026-03-09', warnings: named } });
  }));
  return { requests, typeReads };
}
