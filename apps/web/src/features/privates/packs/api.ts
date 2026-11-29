// SPDX-License-Identifier: AGPL-3.0-only
import { billingContracts, privatesCatalogContracts, privatesPacksContracts } from '@plaingym/shared/contracts';
import { all, billingRequest } from '../../billing/catalog/api.js';

type Contracts = typeof privatesPacksContracts;
export const privatePacksKey = (gymId: string) => ['privates', gymId, 'packs'];
export function createPrivatePacksClient(fetcher: typeof fetch = fetch) {
  const call = <K extends keyof Contracts>(name: K, input?: unknown, params: Record<string, string> = {},
    query: Record<string, string | number | undefined> = {}) =>
    billingRequest(privatesPacksContracts[name], input, params, query, fetcher) as Promise<ReturnType<Contracts[K]['response']['parse']>>;
  return { call,
    packs: () => all(offset => call('listPrivatePacks', undefined, {}, { offset, limit: 100 })),
    credits: (memberId: string, offset: number) => call('getPrivateCredits', undefined, { memberId }, { offset, limit: 25 }),
    /** The lesson type catalog; it answers 404 while private lessons are off. */
    lessonTypes: () => all(offset => billingRequest(privatesCatalogContracts.listLessonTypes, undefined, {}, { offset, limit: 100 }, fetcher)),
    taxes: () => all(offset => billingRequest(billingContracts.listTaxRates, undefined, {}, { offset, limit: 100 }, fetcher)),
  };
}
export const privatePacksClient = createPrivatePacksClient();
export type PrivatePacksClient = ReturnType<typeof createPrivatePacksClient>;
