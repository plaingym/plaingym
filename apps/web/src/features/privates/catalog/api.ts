// SPDX-License-Identifier: AGPL-3.0-only
import { billingContracts, privatesCatalogContracts, staffContracts } from '@plaingym/shared/contracts';
import { all, billingRequest } from '../../billing/catalog/api.js';

type Contracts = typeof privatesCatalogContracts;
export const privatesCatalogKey = (gymId: string) => ['privates', gymId, 'catalog'];
export function createPrivatesCatalogClient(fetcher: typeof fetch = fetch) {
  const call = <K extends keyof Contracts>(name: K, input?: unknown, params: Record<string, string> = {},
    query: Record<string, string | number | undefined> = {}) =>
    billingRequest(privatesCatalogContracts[name], input, params, query, fetcher) as Promise<ReturnType<Contracts[K]['response']['parse']>>;
  return { call,
    types: () => all(offset => call('listLessonTypes', undefined, {}, { offset, limit: 100 })),
    instructors: () => all(offset => call('listInstructors', undefined, {}, { offset, limit: 100 })),
    profiles: () => all(offset => billingRequest(staffContracts.listProfiles, undefined, {}, { offset, limit: 100 }, fetcher)),
    taxes: () => all(offset => billingRequest(billingContracts.listTaxRates, undefined, {}, { offset, limit: 100 }, fetcher)),
  };
}
export const privatesCatalogClient = createPrivatesCatalogClient();
export type PrivatesCatalogClient = ReturnType<typeof createPrivatesCatalogClient>;
