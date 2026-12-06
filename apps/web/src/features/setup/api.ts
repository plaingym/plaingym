// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { setupContracts, ranksContracts } from '@plaingym/shared/contracts';
import { readRefusal, refusalError, createJsonTransport } from '../../lib/api.js';
import { pageLanguage } from '../../lib/i18n.js';

/** The server's refusal codes (`details`) in a parsed error body, never its message. */
function refusalCodes(body: unknown): string[] {
  const details = (body as { error?: { details?: Record<string, unknown> } } | null | undefined)?.error?.details;
  return Object.values(details ?? {}).flat().filter((code) => typeof code === 'string');
}
/** The server's `error.code` in a parsed error body, else none. */
function errorCode(body: unknown) {
  const code = (body as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return typeof code === 'string' ? code : undefined;
}
export function createSetupClient(fetcher: typeof fetch = fetch) {
  function setupToken(): string | null {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const token = fragment.get('token');
    if (token) {
      sessionStorage.setItem('setup.token', token);
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    }
    return token ?? sessionStorage.getItem('setup.token');
  }
  return {
    async call<K extends keyof typeof setupContracts>(name: K,
      input?: unknown,
      jobId?: string): Promise<ReturnType<typeof setupContracts[K]['response']['parse']>['data']> {
      const contract = setupContracts[name];
      const body = 'body' in contract ? contract.body.parse(input) : undefined;
      const token = setupToken();
      const response = await fetcher(jobId ? contract.path.replace('{jobId}', encodeURIComponent(jobId)) : contract.path, {
        method: contract.method.toUpperCase(), credentials: 'same-origin', redirect: 'error',
        // The wizard's language, which the server answers setup requests in before the gym holds one.
        headers: { Accept: 'application/json', 'X-Setup-Language': pageLanguage(), ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(contract.gate === 'uninitialized_install' && name !== 'status' && token ? { 'X-Setup-Token': token } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        const refusal = await readRefusal(response);
        // Only the app's own 503 keeps the code `unavailable` (on the status read, a restore's hold); a proxy's page has none.
        throw refusal.error(response.status === 503 && errorCode(refusal.body) === 'unavailable' ? 'unavailable' : 'request_failed',
          refusalCodes(refusal.body));
      }
      if (name === 'finish') sessionStorage.removeItem('setup.token');
      return parseResponse(contract.response, await response.json()).data as ReturnType<typeof setupContracts[K]['response']['parse']>['data'];
    },
    async catalog() {
      const response = await fetcher(ranksContracts.catalog.path, {
        credentials: 'same-origin', redirect: 'error', headers: { 'X-Setup-Language': pageLanguage() },
      });
      if (!response.ok) throw await refusalError(response, 'request_failed');
      return parseResponse(ranksContracts.catalog.response, await response.json()).data;
    },
    async magicLink(email: string) {
      await createJsonTransport(fetcher, { serverCode: true })('/api/auth/sign-in/magic-link', {
        email, callbackURL: '/setup', errorCallbackURL: '/setup',
      });
    },
  };
}
export const setupClient = createSetupClient();
