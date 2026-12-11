// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';

const changed = 'net::ERR_NETWORK_CHANGED';
const closed = 'net::ERR_CONNECTION_CLOSED';
const signIn = '/api/auth/sign-in/email';
const health = '/healthz';
export const retryableRequest = ({ method, path, error, navigation }) =>
  (error === changed && (method === 'GET' || (method === 'POST' && path === signIn)))
  // A closed connection is retried only for the health document's navigation, the walk's first one.
  || (error === closed && navigation === true && method === 'GET' && path === health);

/** Records a page's failed requests and exceptions, and returns the API requests it is still waiting for. */
export function watchRequests(page, { failedRequests, errors }) {
  const pending = new Set();
  const pathOf = url => { const { pathname, search } = new URL(url); return pathname + search; };
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) pending.add(request); });
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => {
    pending.delete(request);
    // Asset GETs can fail during the same network transition and prevent the SPA from mounting.
    failedRequests.push({ path: pathOf(request.url()), method: request.method(), error: request.failure()?.errorText,
      ...(request.isNavigationRequest() && { navigation: true }) });
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    const request = response.request();
    // A new document is replacing the old one, whose requests may then never report finished or failed. Dropping
    // them here, not when the navigation starts, also covers those the old document sends while it is on its way.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) pending.clear();
    const path = pathOf(response.url());
    if (response.status() >= 400) failedRequests.push({ path, status: response.status() });
    if (response.ok()) {
      for (const failure of failedRequests) {
        if (failure.path === path && failure.method === request.method() && retryableRequest(failure)) failure.recovered = true;
      }
    }
  });
  return pending;
}

/** Retry only eligible transport errors, including events delivered after evaluate rejects. */
export async function retryNetworkChange(operation, { method, path, navigation, failedRequests, errors,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  // A network change is retried once: the walk starts once the host network is quiet (network.mjs), so this is
  // the fallback. The health document's closed connection keeps its two retries while Caddy starts. Each kind
  // counts its own retries, so one doesn't use up the other's.
  const retries = { [changed]: 0, [closed]: 0 };
  const limits = { [changed]: 1, [closed]: 2 };
  for (;;) {
    const firstFailure = failedRequests.length;
    try { return await operation(firstFailure); }
    catch (error) {
      // Let Playwright deliver requestfailed before classifying a generic fetch rejection.
      await pause(0);
      const failures = failedRequests.slice(firstFailure);
      const reason = [changed, closed].find(code => String(error).includes(code)
        && retryableRequest({ method, path, navigation, error: code }));
      const kind = reason === closed || failures.some(failure => failure.error === closed) ? closed : changed;
      if (retries[kind] >= limits[kind] || errors.length || !retryableRequest({ method, path, error: changed })
        || failures.some(failure => !retryableRequest(failure)) || (!reason && !failures.length)) throw error;
      // Navigation errors can carry the transport reason before the event is observed. Keep them in the report too.
      if (reason && !failures.length) failedRequests.push({ path, method, error: reason, ...(navigation && { navigation }) });
      retries[kind]++;
      await pause(500);
    }
  }
}

/** The walk's first navigation, to a static document. Docker's network changes can also close its connection. */
export function openHealthPage(page, origin, { failedRequests, errors, pause }) {
  return retryNetworkChange(async () => {
    const response = await page.goto(origin + health);
    assert.equal(response.status(), 200, 'initial health navigation succeeds');
  }, { method: 'GET', path: health, navigation: true, failedRequests, errors, pause });
}
